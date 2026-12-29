import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test, before, after } from "node:test";
import { deflateSync } from "node:zlib";

// Deliberately short: the upstream bridge does not impose a minimum key length.
const KEY = "fixture-key";
function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (-(crc & 1) & 0xedb88320);
  }
  return (crc ^ -1) >>> 0;
}
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const pngBytes = Buffer.from(PNG, "base64");
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length);
  out.write(type, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}
function pngWith(chunks) {
  return Buffer.concat([pngBytes.subarray(0, 8), ...chunks, pngBytes.subarray(-12)]).toString("base64");
}
const header = (width = 1, height = 1, depth = 8, color = 4, interlace = 0) => {
  const bytes = Buffer.from(pngBytes.subarray(16, 29));
  bytes.writeUInt32BE(width, 0);
  bytes.writeUInt32BE(height, 4);
  bytes.set([depth, color, 0, 0, interlace], 8);
  return chunk("IHDR", bytes);
};
const idat = (pixels) => chunk("IDAT", deflateSync(Buffer.from(pixels)));
const invalidPng = {
  "bad-crc": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf2sAAAAASUVORK5CYII=",
  "no-idat": pngWith([header()]),
  "invalid-zlib": pngWith([header(), chunk("IDAT", Buffer.from([1, 2, 3]))]),
  "trailing-zlib": pngWith([header(), chunk("IDAT", Buffer.concat([deflateSync(Buffer.from([0, 0, 0])), Buffer.from([0])]))]),
  "short-scanline": pngWith([header(), idat([0, 1])]),
  "invalid-filter": pngWith([header(), idat([5, 0, 0])]),
  "oversized-inflate": pngWith([header(), idat(Buffer.alloc(1024 * 1024))]),
  "pixel-limit": pngWith([header(8192, 8192, 1, 0), idat([0, 0])]),
  "palette-index": pngWith([header(2, 1, 8, 3), chunk("PLTE", Buffer.alloc(6)), idat([1, 1, 1])]),
  "unknown-critical": pngWith([header(), chunk("ABCD", Buffer.alloc(0)), idat([0, 0, 0])]),
};
// 2x2 Adam7 grayscale (passes 1, 6, 7) with ancillary metadata and split IDAT.
const split = deflateSync(Buffer.from([0, 1, 0, 2, 1, 3, 1]));
const interlacedPng = pngWith([header(2, 2, 8, 0, 1), chunk("tEXt", Buffer.from("Software\0fixture")),
  chunk("IDAT", split.subarray(0, 3)), chunk("IDAT", split.subarray(3))]);
let child, base, fixtureTmp, logs = "";

// Stub only the SDK boundary, not the bridge or HTTP server. The child never starts a real runtime.
if (process.env.BRIDGE_IMAGE_FIXTURE === "1") {
  const { CopilotClient } = await import("@microsoft/copilot-sdk");
  const mode = process.env.BRIDGE_IMAGE_HANG;
  const idleMs = Number(process.env.IDLE_EXIT_MS);
  if (idleMs > 0) {
    // Run the real idle check on demand with elapsed idle time; leave other timers alone.
    const setInterval = globalThis.setInterval;
    globalThis.setInterval = (callback, ms, ...args) => {
      if (ms !== 30_000) return setInterval(callback, ms, ...args);
      globalThis.setInterval = setInterval;
      process.on("message", (msg) => {
        if (msg !== "check idle") return;
        const now = Date.now;
        Date.now = () => now() + idleMs + 1;
        try { callback(...args); }
        finally { Date.now = now; }
        console.log("fixture checked idle");
      });
      return { unref() {} };
    };
  }
  if (mode === "catalog-no-image-response-close" || mode === "write") {
    const createServer = http.createServer;
    class FixtureResponse extends http.ServerResponse {
      emit(event, ...args) {
        if (mode === "catalog-no-image-response-close" && event === "close" &&
            this.req.url === "/v1/images/generations") return false;
        return super.emit(event, ...args);
      }
      end(...args) {
        if (mode !== "write" || this.req.url !== "/v1/images/generations" || this.statusCode !== 200) {
          return super.end(...args);
        }
        // Hold actual pending socket writes, independently of loopback buffer sizes.
        const socket = this.socket;
        const uncork = socket.uncork;
        const resume = (msg) => {
          if (msg !== "release write") return;
          socket.uncork = uncork;
          while (!socket.destroyed && socket.writableCorked) socket.uncork();
          process.off("message", resume);
        };
        socket.once("close", () => process.off("message", resume));
        process.on("message", resume);
        socket.cork();
        socket.uncork = () => {};
        const result = super.end(...args);
        assert.ok(socket.writableLength > 0 && !this.writableFinished);
        console.log("fixture write waiting");
        return result;
      }
    }
    http.createServer = (listener) => createServer({ ServerResponse: FixtureResponse }, listener);
  }
  const modes = new WeakMap();
  let chatClient;
  if (process.platform === "win32") {
    process.on("message", (msg) => { if (msg === "fixture shutdown") process.emit("SIGTERM", "SIGTERM"); });
  }
  async function waitForMessage(expected) {
    for (;;) {
      const [msg] = await once(process, "message");
      if (msg === expected) return;
    }
  }
  let cleanupWorkspace, cleanupRuntimeStopped = false;
  if (mode === "rm-eio" || mode === "rm-pending") {
    const realRm = fs.promises.rm;
    fs.promises.rm = async (path, options) => {
      if (path === cleanupWorkspace) {
        console.log(cleanupRuntimeStopped ? "fixture removing stopped workspace" : "fixture removal before stop");
        if (mode === "rm-eio") throw Object.assign(new Error("private fixture rm error"), { code: "EIO" });
        await waitForMessage("release rm");
      }
      return realRm(path, options);
    };
    syncBuiltinESMExports();
  }
  const realStart = CopilotClient.prototype.start;
  const realForceStop = CopilotClient.prototype.forceStop;
  CopilotClient.prototype.start = async function () {
    if (!chatClient) { chatClient = this; return; }
    if (process.env.BRIDGE_IMAGE_HANG === "child-env") return realStart.call(this);
    if (process.env.BRIDGE_IMAGE_HANG === "startup") {
      modes.set(this, "startup");
      console.log("fixture startup waiting");
      await waitForMessage("release startup");
      console.log("fixture startup completed");
    }
  };
  CopilotClient.prototype.stop = async function () {};
  CopilotClient.prototype.forceStop = async function () {
    assert.notEqual(this, chatClient, "image recovery must not stop chat's SDK runtime");
    if (process.env.BRIDGE_IMAGE_HANG === "child-env") return realForceStop.call(this);
    const mode = modes.get(this);
    if (!mode) return;
    console.log(`fixture stopping ${mode}`);
    await waitForMessage("confirm runtime exited");
    if (mode === "rm-eio" || mode === "rm-pending") cleanupRuntimeStopped = true;
    console.log(`fixture stopped ${mode}`);
  };
  let firstAuthCheck = true, hangCreate = process.env.BRIDGE_IMAGE_HANG === "create";
  CopilotClient.prototype.getAuthStatus = async function () {
    const isAuthenticated = !firstAuthCheck;
    firstAuthCheck = false;
    return { isAuthenticated, statusMessage: "private SDK auth status" };
  };
  CopilotClient.prototype.listModels = async function () {
    assert.equal(this, chatClient);
    if (mode?.startsWith("catalog")) {
      console.log("fixture catalog waiting");
      await waitForMessage("release catalog");
    }
    return [{ id: "auto", name: "Fixture Auto" }];
  };
  CopilotClient.prototype.createSession = async function (opts) {
    if (this === chatClient) {
      let listener;
      return {
        sessionId: "fixture-chat-session",
        rpc: { model: { list: async () => ({}) } },
        on(handler) { listener = handler; },
        async sendAndWait() {
          listener({ type: "assistant.message_delta", data: { deltaContent: "fixture answer" } });
          return { data: { content: "fixture answer" } };
        },
        async disconnect() {},
      };
    }
    assert.deepEqual(opts.tools.availableTools, ["builtin:image_generation"]);
    assert.deepEqual(opts.tools.imageGeneration, { enabled: true, saveToDisk: false });
    assert.equal(opts.enableConfigDiscovery, false);
    assert.equal(opts.instructions.skipCustomInstructions, true);
    assert.equal(opts.configDirectory, opts.workingDirectory);
    assert.equal(opts.hooks.enableHostHooks, false);
    assert.equal(opts.hooks.enableRepositoryHooks, false);
    assert.equal(opts.extensions.enabled, false);
    assert.equal(opts.skills.enabled, false);
    await writeFile(join(opts.configDirectory, "fixture-state"), "session state");
    if (!cleanupWorkspace && (mode === "rm-eio" || mode === "rm-pending")) {
      cleanupWorkspace = opts.configDirectory;
      modes.set(this, mode);
    }
    // The one-shot image runtime must not inherit bridge or unrelated secrets.
    assert.equal(this.resolvedEnv.BRIDGE_API_KEY, undefined);
    assert.equal(this.resolvedEnv.FIXTURE_UNRELATED_SECRET, undefined);
    assert.ok(this.resolvedEnv.PATH ?? this.resolvedEnv.Path);
    console.log("fixture created");
    if (hangCreate) {
      hangCreate = false;
      modes.set(this, "create");
      await new Promise(() => {});
    }
    const runtime = this;
    let listener, release;
    function emit(type, data) { listener?.({ type, data }); }
    return {
      on(handler) { listener = handler; return () => { listener = undefined; }; },
      async sendAndWait({ prompt }) {
        const call = (kind, toolName, toolCallId, args = { prompt: "Draw a fox" }) => opts.permissions.onRequest({ kind, toolName, toolCallId, args });
        emit("tool.execution_start", { toolName: "image_generation", toolCallId: "image-1" });
        assert.equal((await call("custom-tool", "image_generation", "image-1", { prompt: "Edit", input: "/untrusted" })).kind, "reject");
        assert.equal((await call("shell", "image_generation", "image-1")).kind, "reject");
        assert.equal((await call("custom-tool", "read_file", "image-1")).kind, "reject");
        assert.equal((await call("custom-tool", "image_generation", "image-1", { prompt: "x".repeat(4001) })).kind, "reject");
        assert.equal((await call("custom-tool", "image_generation", "image-1")).kind, "approved");
        emit("tool.execution_start", { toolName: "image_generation", toolCallId: "image-2" });
        assert.equal((await call("custom-tool", "image_generation", "image-2")).kind, "reject");
        if (prompt.includes("fixture-stuck-abort")) modes.set(runtime, "abort");
        if (prompt.includes("fixture-stuck-disconnect")) modes.set(runtime, "disconnect");
        if (prompt.includes("fixture-hang") || prompt.includes("fixture-stuck-abort")) {
          console.log("fixture waiting");
          await new Promise((resolve) => { release = resolve; });
          return;
        }
        if (prompt.includes("fixture-error")) throw new Error("private fixture error text");
        const image = { type: "image", mimeType: "image/png", data: PNG };
        if (prompt.includes("fixture-fake-base64")) image.data = "%%%=";
        if (prompt.includes("fixture-fake-png")) image.data = Buffer.from("not a png").toString("base64");
        if (prompt.includes("fixture-big-image")) image.data = PNG + "A".repeat(29_000_000);
        if (prompt.includes("fixture-noncanonical")) image.data += "\n";
        if (prompt.includes("fixture-path-only")) delete image.data;
        if (prompt.includes("fixture-interlaced")) image.data = interlacedPng;
        const variant = prompt.match(/fixture-png-([a-z-]+)$/)?.[1];
        if (variant) image.data = invalidPng[variant];
        emit("tool.execution_complete", {
          toolCallId: prompt.includes("fixture-wrong-id") ? "image-2" : "image-1",
          success: !prompt.includes("fixture-failed"),
          result: { contents: [image], structuredContent: { savedPath: "/untrusted/private/image.png" } },
        });
      },
      async abort() {
        if (modes.get(runtime) === "abort") await new Promise(() => {});
        console.log("fixture aborted");
        release?.();
      },
      async disconnect() {
        if (modes.get(runtime) === "disconnect") await new Promise(() => {});
        console.log("fixture disconnected");
      },
    };
  };
} else {
  async function startFixture(hang, { turnTimeout = "2000", env = {} } = {}) {
    logs = "";
    fixtureTmp ??= await mkdtemp(join(tmpdir(), "bridge-image-tests-"));
    // Do not pass real auth, proxy settings, or Node preloads to fixtures.
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TMPDIR|TEMP|TMP)$/i.test(name)));
    child = spawn(process.execPath, ["--v8-pool-size=1", "--import", new URL(import.meta.url).href, "server.mjs"], {
      env: { ...inherited, BRIDGE_IMAGE_FIXTURE: "1", PORT: "0", BRIDGE_API_KEY: KEY, UV_THREADPOOL_SIZE: "2",
        NO_COLOR: "1", FIXTURE_UNRELATED_SECRET: "not-a-real-secret", TURN_TIMEOUT_MS: turnTimeout,
        BRIDGE_IMAGE_HANG: hang ?? "", TMPDIR: fixtureTmp, TEMP: fixtureTmp, TMP: fixtureTmp, ...env },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    createInterface({ input: child.stdout }).on("line", (line) => { logs += `${line}\n`; });
    child.stderr.on("data", (chunk) => { logs += chunk; });
    try {
      await until(() => /OpenAI-compatible API on (http:\/\/127\.0\.0\.1:\d+\/v1)/.exec(logs), 30_000, "bridge did not start");
    } catch (error) {
      throw new Error(`${error.message}\n${logs}`, { cause: error });
    }
    base = /OpenAI-compatible API on (http:\/\/127\.0\.0\.1:\d+\/v1)/.exec(logs)[1];
  }
  before(() => startFixture());
  async function stopFixture() {
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      assert.fail(`fixture exited early with ${child.exitCode ?? child.signalCode}: ${logs}`);
    }
    if (child.kill()) await once(child, "exit");
    child = undefined;
  }
  after(async () => {
    try { await stopFixture(); }
    finally { if (fixtureTmp) await rm(fixtureTmp, { recursive: true, force: true }); }
  });

  const count = (text) => logs.split(text).length - 1;
  async function until(predicate, timeoutMs = 10_000, description = "fixture condition not met") {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      if (child.exitCode !== null) break;
      await delay(25);
    }
    assert.fail(`${description} (exit: ${child.exitCode})`);
  }
  const post = (body, { authorization = `Bearer ${KEY}`, signal, raw = false, contentType = "application/json" } = {}) =>
    fetch(`${base}/images/generations`, { method: "POST", signal,
      headers: { authorization, "content-type": contentType }, body: raw ? body : JSON.stringify(body) });

  test("identifies a signed-out SDK runtime without exposing its auth status", async () => {
    const created = count("fixture created");
    const result = await post({ prompt: "Draw a fox" });
    assert.equal(result.status, 502);
    const body = await result.text();
    assert.equal(JSON.parse(body).error.message, "Copilot SDK runtime is not signed in; check the bridge process credentials and PATH");
    assert.ok(!body.includes("private SDK auth status"));
    assert.ok(!logs.includes("private SDK auth status"));
    assert.equal(count("fixture created"), created);
  });

  test("returns one native image as base64 from the approved tool completion", async () => {
    const result = await post({ prompt: "Draw a fox" });
    assert.equal(result.status, 200);
    const body = await result.json();
    assert.equal(body.data?.length, 1);
    assert.ok(body.data[0].b64_json === PNG, "base64 response did not match the image fixture");
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.deepEqual(await readdir(fixtureTmp), []);
    await until(() => count("fixture disconnected") === 1);
  });

  for (const variant of Object.keys(invalidPng)) {
    test(`rejects PNG with ${variant}`, async () => {
      assert.equal((await post({ prompt: `fixture-png-${variant}` })).status, 502);
    });
  }

  test("accepts interlaced PNG with split image data and ancillary metadata", async () => {
    const result = await post({ prompt: "fixture-interlaced" });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).data[0].b64_json, interlacedPng);
  });

  test("rejects unauthenticated image requests before creating a session", async () => {
    const created = count("fixture created");
    const result = await post({ prompt: "Draw a fox" }, { authorization: "" });
    assert.equal(result.status, 401);
    assert.equal(count("fixture created"), created);
  });

  test("requires JSON media type before starting a billable request", async () => {
    const created = count("fixture created");
    const result = await post({ prompt: "Draw a fox" }, { contentType: "text/plain" });
    assert.equal(result.status, 415);
    assert.equal(count("fixture created"), created);
  });

  test("rejects malformed, oversized or unsupported input before creating a session", async () => {
    const created = count("fixture created");
    for (const body of [null, [], { prompt: 3 }, { prompt: " " }, { prompt: "x".repeat(4001) },
      { prompt: "Draw a fox", n: 2 }, { prompt: "Draw a fox", response_format: "url" }]) {
      assert.equal((await post(body)).status, 400);
    }
    const badJson = await post('{"private input"', { raw: true });
    assert.equal(badJson.status, 400);
    assert.ok(!(await badJson.text()).includes("private input"));
    assert.equal((await post({ prompt: "x".repeat(20_000) })).status, 413);
    assert.equal(count("fixture created"), created);
  });

  test("rejects an oversized chunked upload without starting a session", async () => {
    const created = count("fixture created");
    const status = await new Promise((resolve, reject) => {
      const req = http.request(`${base}/images/generations`, { method: "POST",
        headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.write("x".repeat(8192));
      req.end("x".repeat(8193));
    });
    assert.equal(status, 413);
    assert.equal(count("fixture created"), created);
  });

  test("does not return mismatched, failed, malformed, oversized or filesystem-only output", async () => {
    for (const variant of ["wrong-id", "failed", "fake-base64", "fake-png", "big-image", "path-only", "noncanonical"]) {
      const result = await post({ prompt: `fixture-${variant}` });
      assert.equal(result.status, 502, variant);
      assert.ok(!(await result.text()).includes("/untrusted"));
    }
  });

  test("sanitizes SDK failures", async () => {
    const result = await post({ prompt: "fixture-error" });
    assert.equal(result.status, 502);
    assert.ok(!(await result.text()).includes("private fixture error text"));
    assert.ok(!logs.includes("private fixture error text"));
  });

  test("times out, aborts the tool, cleans up and frees the generation slot", async () => {
    const abortions = count("fixture aborted"), disconnections = count("fixture disconnected");
    const result = await post({ prompt: "fixture-hang" });
    assert.equal(result.status, 504);
    await until(() => count("fixture aborted") === abortions + 1 && count("fixture disconnected") === disconnections + 1);
    await delay(50);
    assert.equal((await post({ prompt: "Draw a fox" })).status, 200);
  });

  test("limits parallel image requests and cancels generation when the client goes away", async () => {
    const waits = count("fixture waiting"), abortions = count("fixture aborted"), disconnections = count("fixture disconnected");
    const controller = new AbortController();
    const first = assert.rejects(post({ prompt: "fixture-hang" }, { signal: controller.signal }), { name: "AbortError" });
    await until(() => count("fixture waiting") === waits + 1);
    assert.equal((await post({ prompt: "Draw another fox" })).status, 429);
    controller.abort();
    await first;
    await until(() => count("fixture aborted") === abortions + 1 && count("fixture disconnected") === disconnections + 1);
    await delay(50);
    assert.equal((await post({ prompt: "Draw a fox" })).status, 200);
  });

  const invalidChat = () => fetch(`${base}/chat/completions`, { method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: "{}" });
  test("holds outbound capacity while an image response is still flushing", async () => {
    await stopFixture();
    await startFixture("write");
    assert.equal((await post({ prompt: "first auth check" })).status, 502);
    const pending = post({ prompt: "Draw a fox" });
    // Attach a handler immediately so a failure cannot leave an unhandled rejection.
    pending.catch(() => {});
    await until(() => logs.includes("fixture write waiting"));
    assert.equal((await post({ prompt: "Draw another fox" })).status, 429);
    assert.equal((await invalidChat()).status, 400);
    child.send("release write");
    const response = await pending;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data[0].b64_json, PNG);
    assert.equal((await invalidChat()).status, 400);
  });
  for (const phase of ["abort", "disconnect", "create"]) {
    test(`recovers from hung SDK ${phase} without releasing the image slot before runtime stop`, async () => {
      await stopFixture();
      await startFixture(phase === "create" ? "create" : undefined);
      assert.equal((await post({ prompt: "first auth check" })).status, 502);
      const timedOut = await post({ prompt: `fixture-stuck-${phase}` });
      assert.equal(timedOut.status, 504);
      await until(() => logs.includes(`fixture stopping ${phase}`));
      assert.equal((await post({ prompt: "still busy" })).status, 429);
      assert.equal((await invalidChat()).status, 400);
      child.send("confirm runtime exited");
      await until(() => logs.includes(`fixture stopped ${phase}`));
      let reply;
      await until(async () => (reply = await post({ prompt: "Draw again" })).status === 200);
      assert.equal((await reply.json()).data[0].b64_json, PNG);
    });
  }

  test("quarantines an unconfirmed stop at the cleanup deadline and recovers after late confirmation", async () => {
    await stopFixture();
    await startFixture(undefined, { env: idleEnv });
    assert.equal((await post({ prompt: "first auth check" })).status, 502);
    assert.equal((await post({ prompt: "fixture-stuck-abort" })).status, 504);
    await until(() => logs.includes("Image runtime cleanup could not be confirmed"), 15_000);
    await checkIdle();
    assert.doesNotMatch(logs, /idle for .* min, exiting/);
    const unavailable = await post({ prompt: "probe cleanup" });
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).error.message, "Image runtime is unavailable");
    let reply;
    assert.equal((await invalidChat()).status, 400);
    child.send("confirm runtime exited");
    await until(async () => (reply = await post({ prompt: "Draw again" })).status === 200);
    assert.equal((await reply.json()).data[0].b64_json, PNG);
  });

  const idleEnv = { IDLE_EXIT_MS: "1000" };
  async function checkIdle() {
    const checks = count("fixture checked idle");
    child.send("check idle");
    await until(() => count("fixture checked idle") === checks + 1, 10_000, "idle check did not run");
  }

  async function beginWorkspaceCleanup(mode) {
    await stopFixture();
    await startFixture(mode, { turnTimeout: "30000", env: idleEnv });
    assert.equal((await post({ prompt: "first auth check" })).status, 502);
    assert.deepEqual(await readdir(fixtureTmp), []);
    const pending = post({ prompt: "Draw a fox" });
    pending.catch(() => {});
    await until(() => logs.includes(`fixture stopping ${mode}`));
    const dirs = await readdir(fixtureTmp);
    assert.equal(dirs.length, 1);
    const workspace = join(fixtureTmp, dirs[0]);
    assert.equal(await readFile(join(workspace, "fixture-state"), "utf8"), "session state");
    assert.equal((await post({ prompt: "still busy" })).status, 429);
    child.send("confirm runtime exited");
    await until(() => logs.includes("fixture removing stopped workspace"));
    assert.ok(!logs.includes("fixture removal before stop"));
    return { pending, workspace };
  }

  test("keeps a failed workspace deletion quarantined until the idle bridge exits", async (t) => {
    const { pending, workspace } = await beginWorkspaceCleanup("rm-eio");
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const failed = await pending;
    assert.equal(failed.status, 502);
    assert.equal((await failed.json()).error.message, "Copilot image generation failed");
    assert.equal(await readFile(join(workspace, "fixture-state"), "utf8"), "session state");
    const unavailable = await post({ prompt: "must not start another image runtime" });
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).error.message, "Image runtime is unavailable");
    assert.equal(count("fixture created"), 1);
    await until(() => logs.includes("Image runtime cleanup could not be confirmed"));
    assert.ok(!logs.includes("private fixture rm error"));
    assert.ok(!logs.includes(workspace));
    const chat = await fetch(`${base}/chat/completions`, { method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "still available" }] }) });
    assert.equal(chat.status, 200);
    assert.equal((await chat.json()).choices[0].message.content, "fixture answer");
    assert.equal((await post({ prompt: "still quarantined before idle exit" })).status, 503);
    assert.equal(count("fixture created"), 1);

    const exited = once(child, "close");
    await checkIdle();
    assert.match(logs, /idle for .* min, exiting/, "terminal cleanup failure must not block idle exit");
    assert.deepEqual(await exited, [0, null]);
    child = undefined;
    await startFixture();
    assert.equal((await post({ prompt: "first auth check after restart" })).status, 502);
    const recovered = await post({ prompt: "Draw again" });
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).data[0].b64_json, PNG);
    assert.equal(await readFile(join(workspace, "fixture-state"), "utf8"), "session state");
  });

  test("quarantines a pending workspace deletion at the deadline and recovers after late deletion", async () => {
    const { pending, workspace } = await beginWorkspaceCleanup("rm-pending");
    assert.equal((await post({ prompt: "still deleting" })).status, 429);
    assert.equal((await pending).status, 502);
    await checkIdle();
    assert.doesNotMatch(logs, /idle for .* min, exiting/);
    assert.equal((await post({ prompt: "not yet deleted" })).status, 503);
    assert.equal(await readFile(join(workspace, "fixture-state"), "utf8"), "session state");
    child.send("release rm");
    let reply;
    await until(async () => (reply = await post({ prompt: "Draw again" })).status === 200);
    assert.equal((await reply.json()).data[0].b64_json, PNG);
    assert.deepEqual(await readdir(fixtureTmp), []);
  });

  test("closing a pipelined connection cancels the queued image and permits idle exit", async (t) => {
    await stopFixture();
    await startFixture("catalog-no-image-response-close", { turnTimeout: "60000", env: idleEnv });
    const url = new URL(base);
    const socket = connect({ host: url.hostname, port: Number(url.port) });
    t.after(() => socket.destroy());
    await once(socket, "connect");
    assert.equal((await post({ prompt: "Draw a fox" })).status, 502); // fixture starts signed out
    const head = `Host: ${url.host}\r\nAuthorization: Bearer ${KEY}\r\n`;
    const body = JSON.stringify({ prompt: "fixture-hang" });
    socket.write(`GET /v1/models HTTP/1.1\r\n${head}\r\n` +
      `POST /v1/images/generations HTTP/1.1\r\n${head}Content-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    await until(() => logs.includes("fixture waiting"));
    socket.destroy();
    await until(() => logs.includes("fixture aborted") && logs.includes("fixture disconnected"), 3000,
      "socket close did not abort and disconnect the queued image session");
    await until(async () => (await readdir(fixtureTmp)).length === 0, 3000,
      "cancelled image workspace was not removed");
    child.send("release catalog");

    const exited = once(child, "close");
    await checkIdle();
    assert.match(logs, /idle for .* min, exiting/, "disconnected pipelined responses must not block idle exit");
    assert.deepEqual(await exited, [0, null]);
    child = undefined;
  });

  test("regular JSON chat and SSE continuation still finish normally", async () => {
    await stopFixture();
    await startFixture();
    const chat = (messages, stream) => fetch(`${base}/chat/completions`, { method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages, stream }) });
    const first = { role: "user", content: "first turn" };
    const response = await chat([first], false);
    assert.equal(response.status, 200);
    const answer = (await response.json()).choices[0].message;
    assert.equal(answer.content, "fixture answer");
    const stream = await chat([first, answer, { role: "user", content: "second turn" }], true);
    assert.equal(stream.status, 200);
    assert.equal(stream.headers.get("x-copilot-session-reused"), "true");
    const sse = await stream.text();
    assert.match(sse, /"content":"fixture answer"/);
    assert.match(sse, /data: \[DONE\]\n\n$/);
  });

  test("preserves optional auth on loopback but rejects untrusted Host without a key", async () => {
    await stopFixture();
    await startFixture(undefined, { env: { BRIDGE_API_KEY: "" } });
    const body = JSON.stringify({ prompt: "Draw a fox" });
    const denied = await new Promise((resolve, reject) => {
      const req = http.request(`${base}/images/generations`, { method: "POST",
        headers: { host: "untrusted.example", "content-type": "application/json" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end(body);
    });
    assert.equal(denied, 403);
    assert.equal((await post({ prompt: "first auth check" }, { authorization: "" })).status, 502);
    assert.equal((await post({ prompt: "Draw a fox" }, { authorization: "" })).status, 200);
  });

  test("passes only required XDG variables to the spawned SDK child", async (t) => {
    await stopFixture();
    const directory = await mkdtemp(join(tmpdir(), "bridge-child-env-test-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const cli = join(directory, "fake-copilot.js");
    const report = join(directory, "env-check.json");
    await writeFile(cli, `const fs = require("node:fs");
      const env = process.env;
      fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({
        config: env.XDG_CONFIG_HOME === "fixture-config",
        cache: env.XDG_CACHE_HOME === "fixture-cache",
        data: env.XDG_DATA_HOME === "fixture-data",
        activationAbsent: env.XDG_ACTIVATION_TOKEN === undefined,
        unknownAbsent: env.XDG_FIXTURE_UNKNOWN === undefined,
        bridgeKeyAbsent: env.BRIDGE_API_KEY === undefined,
        unrelatedAbsent: env.FIXTURE_UNRELATED_SECRET === undefined,
        testAuthForwarded: env.GH_TOKEN === "synthetic-gh-fixture",
      }));
      process.exit(1); // No runtime handshake or provider access.
    `);
    // This fixture launches a real Node child to report its environment; it isn't a timeout test.
    await startFixture("child-env", { turnTimeout: "30000", env: {
      COPILOT_CLI_PATH: cli, XDG_CONFIG_HOME: "fixture-config", XDG_CACHE_HOME: "fixture-cache",
      XDG_DATA_HOME: "fixture-data", XDG_ACTIVATION_TOKEN: "synthetic-activation-marker",
      XDG_FIXTURE_UNKNOWN: "synthetic-unknown-marker", GH_TOKEN: "synthetic-gh-fixture",
    } });
    assert.equal((await post({ prompt: "offline child environment check" })).status, 502);
    assert.deepEqual(JSON.parse(await readFile(report, "utf8")), {
      config: true, cache: true, data: true, activationAbsent: true, unknownAbsent: true,
      bridgeKeyAbsent: true, unrelatedAbsent: true, testAuthForwarded: true,
    });
  });

  function signalShutdown(running) {
    if (process.platform === "win32") running.send("fixture shutdown");
    else running.kill("SIGTERM");
  }

  test("shutdown reaches the cleanup deadline when an already pending stop never confirms", async (t) => {
    await stopFixture();
    await startFixture("create");
    const running = child;
    const exited = once(running, "close");
    t.after(() => { if (running.exitCode !== null) child = undefined; });
    assert.equal((await post({ prompt: "first auth check" })).status, 502);
    assert.equal((await post({ prompt: "wait for cleanup" })).status, 504);
    await until(() => logs.includes("fixture stopping create"));
    signalShutdown(running);
    assert.deepEqual(await exited, [0, null]);
    assert.match(logs, /Image runtime cleanup could not be confirmed/);
  });

  test("shutdown waits for the image startup race and both stop confirmations", async (t) => {
    await stopFixture();
    await startFixture("startup", { turnTimeout: "10000" });
    const running = child;
    const exited = once(running, "close");
    t.after(() => { if (running.exitCode !== null) child = undefined; });
    const response = post({ prompt: "fixture shutdown" }).catch(() => undefined);
    await until(() => logs.includes("fixture startup waiting"));
    signalShutdown(running);
    await until(() => count("fixture stopping startup") === 1);
    await delay(3300);
    assert.equal(running.exitCode, null, "bridge exited before image stop was confirmed");
    running.send("confirm runtime exited");
    await until(() => count("fixture stopped startup") === 1);
    assert.equal(running.exitCode, null, "bridge exited while startup could still spawn");
    running.send("release startup");
    await until(() => count("fixture stopping startup") === 2);
    running.send("confirm runtime exited");
    assert.deepEqual(await exited, [0, null]);
    await response;
    assert.equal(count("fixture stopped startup"), 2);
    assert.equal(count("fixture created"), 0);
  });
}
