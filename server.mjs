import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as zlib from "node:zlib";
import { CopilotClient, RuntimeConnection, approveAll, defineTool } from "@microsoft/copilot-sdk";

const VERSION = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
const PORT = Number(process.env.PORT ?? 8787);
const API_KEY = process.env.BRIDGE_API_KEY; // optional bearer token
const DEFAULT_MODEL = process.env.DEFAULT_MODEL ?? "auto";
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS ?? 60 * 60 * 1000);
const TURN_TIMEOUT_MS = Number(process.env.TURN_TIMEOUT_MS ?? 600_000);
const KNOWN_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const CONTEXT_TIERS = ["default", "long_context"];
// Hermes folds `<model>-900k` into a "Large context" switch on `<model>`; no other suffix gets one.
const LONG_CONTEXT_SUFFIX = "-900k";
const BUSY_WAIT_MS = Number(process.env.BUSY_WAIT_MS ?? 30_000);
const EMIT_REASONING = !/^(0|false|no|off)$/i.test(process.env.EMIT_REASONING ?? "");
const TOOL_BATCH_MS = 250; // window to collect parallel tool calls from one assistant message
// `auto`/Fusion route per request to models whose runtime budget is lower than the catalog
// says (claude-* ran with a 200k window under auto). Advertise the smallest real budget so
// clients compact in time; override when Copilot changes it.
const AUTO_CONTEXT_WINDOW = Number(process.env.AUTO_CONTEXT_WINDOW ?? 200_000);
// Fusion tiers that accept the 1M context size, and the window advertised for it. Probed against
// Copilot: `standard` took a 517k-token prompt with context_tier=long_context (the session limit
// was 922k). Other tiers can route to different limits; do not infer long-tier support from one turn.
const FUSION_LONG_CONTEXT_TIERS = (process.env.FUSION_LONG_CONTEXT_TIERS ?? "standard").split(",").map((t) => t.trim()).filter(Boolean);
const FUSION_LONG_CONTEXT_WINDOW = Number(process.env.FUSION_LONG_CONTEXT_WINDOW ?? 900_000);
// SSE headers are held back this long so early failures (e.g. prompt too long) still get a
// real HTTP status that clients can classify, instead of a broken 200 stream.
const STREAM_HEADER_DELAY_MS = Number(process.env.STREAM_HEADER_DELAY_MS ?? 8_000);
// Exit after this long without any HTTP request (0 = never). The Hermes plugin sets it so a
// bridge shared by several Hermes processes outlives whichever process started it.
const IDLE_EXIT_MS = Number(process.env.IDLE_EXIT_MS ?? 0);
// Context compaction belongs to the client: it owns the transcript and sends it whole on every
// request, so a Copilot-side summary would leave the two histories out of step. Off by default;
// `SDK_COMPACTION=1` restores Copilot's infinite sessions (useful for clients that never compact).
const SDK_COMPACTION = /^(1|true|yes|on)$/i.test(process.env.SDK_COMPACTION ?? "");
// `infiniteSessions.enabled: false` alone does not stop the runtime from compacting (probed with
// SDK 1.0.34): thresholds of 1 stop the background compaction at 80% and the turn block at 95%.
// What remains is the compaction the runtime forces once a prompt no longer fits; the bridge
// aborts that turn and returns context_length_exceeded instead (see onCompactionStart).
const INFINITE_SESSIONS_OFF = { enabled: false, backgroundCompactionThreshold: 1, bufferExhaustionThreshold: 1 };
const USAGE_FILE = process.env.COPILOT_BRIDGE_USAGE_FILE;

// ---------- logging ----------
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = paint(2), red = paint(31), green = paint(32), yellow = paint(33), cyan = paint(36), bold = paint(1);
const log = (...a) => console.log(dim(new Date().toISOString().slice(11, 23)), ...a);
const n = (x) => Math.round(x ?? 0).toLocaleString("en-US");
const aiu = (x) => (x ?? 0).toFixed(4);
const short = (id) => id.slice(0, 8);
let usageFailureLogged = false;
const safeErrorMessage = (message) => String(message).replace(/https?:\/\/[^\s"'<>]+/gi, "[url]").slice(0, 300);
function usageFailure(error) {
  if (usageFailureLogged) return;
  usageFailureLogged = true;
  log(red(`usage file write failed: ${error?.message ?? error}`));
}
function usageLog(event) {
  if (!USAGE_FILE) return;
  try {
    mkdirSync(dirname(USAGE_FILE), { recursive: true });
    appendFileSync(USAGE_FILE, `${JSON.stringify({ ts: new Date().toISOString(), bridge_version: VERSION, ...event })}\n`, "utf8");
  } catch (e) {
    usageFailure(e);
  }
}
if (USAGE_FILE) {
  try {
    if (statSync(USAGE_FILE).size > 50 * 1024 * 1024) {
      try { unlinkSync(`${USAGE_FILE}.1`); } catch (e) { if (e.code !== "ENOENT") throw e; }
      renameSync(USAGE_FILE, `${USAGE_FILE}.1`);
    }
  } catch (e) {
    if (e.code !== "ENOENT") usageFailure(e);
  }
}
// A client's stable conversation id (Hermes sends its session id), as body `session_key` or header
// `x-session-key`. Keyed requests only continue sessions with the same key, so conversations whose
// first messages look alike never share a Copilot session and every mismatch is explained for the
// right session. Requests without one keep matching on history alone.
const sessionKey = (v) => (typeof v === "string" ? v.trim().slice(0, 200) : "");

// SDK v2 needs an explicit mode; "coding-agent" keeps v1's defaults (signed-in Copilot user,
// ~/.copilot state). The runtime runs as a child process over stdio, as in v1, so a native runtime
// crash cannot take the HTTP server down with it. Setting the SDK's own
// COPILOT_SDK_DEFAULT_CONNECTION (`inprocess` or `stdio`) selects the SDK default resolution instead.
const client = new CopilotClient({
  mode: "coding-agent",
  runtime: process.env.COPILOT_SDK_DEFAULT_CONNECTION ? RuntimeConnection.forDefault() : RuntimeConnection.forSpawnedStdio(),
});
// Started after the port is bound (see bottom), so a second instance racing for the same port
// exits immediately instead of spawning a Copilot runtime first.
let clientReady;

// ---------- message normalisation / session matching ----------
const text = (c) =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("") : "";

const isSys = (m) => m.role === "system" || m.role === "developer";
const imageUrls = (c) =>
  Array.isArray(c)
    ? c.flatMap((p) => (p?.type === "image_url" ? [p.image_url?.url ?? p.image_url] : p?.type === "input_image" ? [p.image_url?.url ?? p.image_url] : [])).filter((u) => typeof u === "string")
    : [];
// Images are compared by a hash of their URL/data so replayed history can be matched cheaply.
const imgSig = (u) => createHash("sha1").update(u).digest("hex").slice(0, 16);
const norm = (m) => ({
  role: m.role,
  content: text(m.content).trim(),
  calls: (m.tool_calls ?? []).map((t) => ({ id: t.id, name: t.function?.name, args: t.function?.arguments ?? "" })),
  toolCallId: m.tool_call_id ?? "",
  images: imageUrls(m.content).map((url) => ({ url, sig: imgSig(url) })),
});
const splitMessages = (messages) => ({
  system: messages.filter(isSys).map((m) => text(m.content)).join("\n\n"),
  convo: messages.filter((m) => !isSys(m)).map(norm),
});

// Assistant messages with tool calls are compared by call ids only (clients often rewrite their text).
// Tool results are compared by tool_call_id only: agents such as Hermes shrink or dedupe old tool
// outputs in place, and the live session already holds the original result for that call id.
const sigs = (m) => m.images.map((i) => i.sig).join();
const sameMsg = (a, b) =>
  a.role === b.role &&
  (a.role === "assistant" && (a.calls.length || b.calls.length)
    ? a.calls.map((c) => c.id).join() === b.calls.map((c) => c.id).join()
    : a.role === "tool" && a.toolCallId
      ? a.toolCallId === b.toolCallId
      : a.content === b.content && a.toolCallId === b.toolCallId && sigs(a) === sigs(b));
const isPrefix = (prefix, all) => prefix.length <= all.length && prefix.every((m, i) => sameMsg(m, all[i]));

const renderMsg = (m) => {
  if (m.role === "tool") return `TOOL RESULT (${m.toolCallId}): ${m.content}`;
  const calls = m.calls.map((c) => `\n[tool call ${c.id}: ${c.name}(${c.args})]`).join("");
  return `${m.role.toUpperCase()}: ${m.content}${calls}`;
};

// Turns the new messages into a prompt plus image attachments (resolved to base64 blobs).
async function buildTurn(msgs) {
  const urls = msgs.flatMap((m) => m.images.map((i) => i.url));
  const attachments = [];
  for (const [i, url] of urls.entries()) {
    const { data, mimeType } = await loadImage(url);
    attachments.push({ type: "blob", data, mimeType, displayName: `image-${i + 1}` });
  }
  let k = 0;
  const label = (m) => (m.images.length ? ` ${m.images.map(() => `[image-${++k}]`).join(" ")}` : "");
  const body = msgs.map((m) => renderMsg(m) + label(m)).join("\n\n");
  const prompt =
    msgs.length === 1 && msgs[0].role === "user"
      ? msgs[0].content + (urls.length > 1 ? label(msgs[0]) : "")
      : msgs.some((m) => m.role === "tool")
        ? "Conversation so far, including tool calls that were ALREADY executed and their results. " +
          "Do not repeat those calls; use their results and continue from the last message.\n\n" + body
        : body;
  return { prompt: prompt || "Describe the attached image(s).", attachments };
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
async function loadImage(url) {
  const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(url);
  if (m) {
    const data = m[2] ? m[3] : Buffer.from(decodeURIComponent(m[3])).toString("base64");
    return { mimeType: m[1], data };
  }
  if (!/^https?:\/\//i.test(url)) throw Object.assign(new Error("image_url must be a data: or http(s) URL"), { status: 400 });
  const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw Object.assign(new Error(`could not fetch image (${r.status}): ${url.slice(0, 100)}`), { status: 400 });
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_IMAGE_BYTES) throw Object.assign(new Error("image too large"), { status: 400 });
  const mimeType = (r.headers.get("content-type") ?? "").split(";")[0] || "image/png";
  return { mimeType, data: buf.toString("base64") };
}

// ---------- sessions ----------
// One live Copilot session per conversation. A request whose messages extend a known
// session's recorded history continues that session (only new messages are sent), which
// keeps Copilot-side context and the prompt cache intact.
const entries = [];
const newTotals = () => ({ requests: 0, api_calls: 0, prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, nano_aiu: 0, cost_multiplier: 0 });

// Why entry `e` can't continue this request (null = it can). Used for matching and for logging.
const clip = (s) => JSON.stringify(s.length > 60 ? `${s.slice(0, 57)}...` : s);
function systemDiff(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const from = Math.max(0, i - 20);
  return `system prompt changed (${n(a.length)} -> ${n(b.length)} chars, first difference at char ${n(i)}: ${clip(a.slice(from, i + 40))} -> ${clip(b.slice(from, i + 40))})`;
}
const callList = (calls) => `[${calls.map((c) => `${(c.id ?? "").slice(-12)}:${c.name}`).join(", ")}]`;
function mismatch(e, model, system, convo, opts) {
  if (e.model !== model) return "model differs";
  if (e.system !== system) return systemDiff(e.system, system);
  if (e.opts !== opts) return "tools/reasoning options changed";
  if (e.history.length >= convo.length) return `history not longer than session (${convo.length} <= ${e.history.length})`;
  const at = e.history.findIndex((m, i) => !sameMsg(m, convo[i]));
  if (at >= 0) {
    const a = e.history[at], b = convo[at];
    const what = a.role !== b.role ? "role" : a.toolCallId !== b.toolCallId ? `tool_call_id ${a.toolCallId.slice(-12)} -> ${b.toolCallId.slice(-12)}`
      : a.calls.length || b.calls.length ? `tool call ids: session has ${callList(a.calls)}, request has ${callList(b.calls)}` : sigs(a) !== sigs(b) ? "images" : `content ${a.content.length}->${b.content.length} chars`;
    return `history diverges at message #${at} (${a.role} vs ${b.role}: ${what})`;
  }
  const rest = convo.slice(e.history.length);
  const results = rest.filter((m) => m.role === "tool");
  if (e.issued.length) {
    const missing = e.issued.filter((id) => !results.some((t) => t.toolCallId === id));
    if (missing.length) return `missing tool results for ${missing.join(",")}`;
    if (results.length !== rest.length) return "extra messages besides the awaited tool results";
  } else if (results.length) return "tool results for calls this session did not issue";
  if (e.busy) return "busy";
  return null;
}

function findEntry(model, system, convo, opts, key) {
  let best, closest, reason, busy = false;
  for (const e of entries) {
    if ((e.key ?? "") !== key) continue; // keyed requests only match their own conversation
    const why = mismatch(e, model, system, convo, opts);
    if (!why) { if (!best || e.history.length > best.history.length) best = e; continue; }
    if (why === "busy") busy = true;
    // Remember the most relevant failed candidate for diagnostics.
    if (e.model === model && (!closest || e.lastUsed > closest.lastUsed)) { closest = e; reason = why; }
  }
  return { entry: best, closest, reason, busy };
}

// If the matching session is still finishing a previous request, wait for it instead of forking.
async function acquireEntry(model, system, convo, opts, key) {
  const deadline = Date.now() + BUSY_WAIT_MS;
  for (;;) {
    const r = findEntry(model, system, convo, opts, key);
    if (r.entry || !r.busy || Date.now() > deadline) return r;
    await new Promise((ok) => setTimeout(ok, 100));
  }
}

function dropEntry(entry) {
  const i = entries.indexOf(entry);
  if (i >= 0) entries.splice(i, 1);
  entry.session.disconnect().catch(() => {});
}

setInterval(() => {
  const now = Date.now();
  for (const e of [...entries]) if (!e.busy && now - e.lastUsed > SESSION_TTL_MS) dropEntry(e);
}, 60_000).unref();

const contextOut = (c) => c && {
  used_tokens: c.currentTokens,
  limit_tokens: c.tokenLimit,
  percent: c.tokenLimit ? Math.round((c.currentTokens / c.tokenLimit) * 1000) / 10 : undefined,
  system_tokens: c.systemTokens,
  conversation_tokens: c.conversationTokens,
  tool_definition_tokens: c.toolDefinitionsTokens,
  messages: c.messagesLength,
};
const totalsOut = (t) => ({
  requests: t.requests,
  api_calls: t.api_calls,
  tokens: { prompt: t.prompt_tokens, completion: t.completion_tokens, cached: t.cached_tokens },
  cache_hit_ratio: t.prompt_tokens ? Math.round((t.cached_tokens / t.prompt_tokens) * 1000) / 1000 : 0,
  ai_units: t.nano_aiu / 1e9,
  cost_multiplier: t.cost_multiplier,
});
const sessionInfo = (e) => ({
  id: e.session.sessionId,
  ...(e.key && { session_key: e.key }),
  model: e.model,
  actual_model: e.actualModel,
  reasoning_effort: e.effort,
  fusion_tier: e.fusionTier,
  context_tier: e.contextTier,
  created: new Date(e.createdAt).toISOString(),
  last_used: new Date(e.lastUsed).toISOString(),
  messages: e.history.length,
  awaiting_tool_results: e.issued,
  usage: totalsOut(e.totals),
  context: contextOut(e.context),
});

// ---------- turns ----------
// A turn runs inside one session.sendAndWait. When the model calls a client-supplied tool,
// the handler parks until a later HTTP request delivers the result, and the current HTTP
// request is answered with `tool_calls`.
function startTurn(entry, prompt, attachments = []) {
  const t = (entry.turn = { outcome: null, waiter: null, batch: [], timer: null });
  entry.session.sendAndWait({ prompt, ...(attachments.length && { attachments }) }, TURN_TIMEOUT_MS).then(
    (reply) => emit(entry, { type: "final", content: reply?.data?.content ?? "" }),
    (error) => emit(entry, { type: "error", error }),
  );
  return t;
}
// With SDK_COMPACTION off, a compaction that starts anyway is stopped: a background one is
// cancelled; a turn-blocking one (the prompt no longer fits the window of the model Copilot
// routed to) aborts the turn and fails the request with Copilot's own "prompt budget" wording,
// which the HTTP layer turns into an OpenAI context_length_exceeded error so the client compacts.
// The failed turn drops the session; the client's compacted transcript starts a new one.
function onCompactionStart(entry, d = {}) {
  const sid = short(entry.session.sessionId), size = `${n(d.currentTokens)}/${n(d.tokenLimit)} tokens`;
  if (SDK_COMPACTION) return log(dim(`  Copilot compacting session ${sid} (${d.execution ?? "?"}, ${size})`));
  if (d.execution === "background") {
    log(dim(`  cancelling Copilot's background compaction in session ${sid} (${size})`));
    usageLog({ type: "compaction", kind: "background", model: entry.model, session_key: entry.key || null });
    entry.session.rpc.history.cancelBackgroundCompaction().catch((e) => log(red(`  cancel failed: ${e?.message ?? e}`)));
    return;
  }
  log(yellow(`  prompt exceeds the window in session ${sid} (${size}); stopping Copilot's compaction, the client compacts`));
  usageLog({ type: "compaction", kind: "turn", model: entry.model, session_key: entry.key || null });
  emit(entry, { type: "error", error: Object.assign(new Error(
    `Request exceeds the model's prompt budget (${d.currentTokens} tokens; limit ${d.tokenLimit}). The bridge leaves compaction to the client.`,
  ), { status: 400 }) });
  entry.session.abort().catch(() => {});
}
function emit(entry, outcome) {
  const t = entry.turn;
  if (!t) return;
  if (t.waiter) { const w = t.waiter; t.waiter = null; w(outcome); } else t.outcome = outcome;
}
const takeOutcome = (entry) =>
  new Promise((resolve) => {
    const t = entry.turn;
    if (!t) return resolve({ type: "error", error: new Error("no active turn in this session") });
    if (t.outcome) { const o = t.outcome; t.outcome = null; resolve(o); } else t.waiter = resolve;
  });

function toolsFromRequest(entry, tools) {
  return tools
    .filter((t) => t.type === "function" && t.function?.name)
    .map((t) =>
      defineTool(t.function.name, {
        description: t.function.description ?? "",
        parameters: t.function.parameters ?? { type: "object", properties: {} },
        overridesBuiltInTool: true,
        skipPermission: true,
        // The client sent these tools for this turn; never hide them behind Copilot's tool search.
        defer: "never",
        handler: (args, inv) =>
          new Promise((resolve) => {
            const turn = entry.turn;
            entry.pending.set(inv.toolCallId, resolve);
            turn.batch.push({ id: inv.toolCallId, name: t.function.name, arguments: JSON.stringify(args ?? {}) });
            clearTimeout(turn.timer);
            turn.timer = setTimeout(() => {
              const calls = turn.batch;
              turn.batch = [];
              emit(entry, { type: "tool_calls", calls });
            }, TOOL_BATCH_MS);
          }),
      }),
    );
}

async function createEntry({ model, backendModel = model, system, opts, effort, fusionTier, contextTier, tools, key = "" }) {
  const entry = {
    model, system, opts, effort, fusionTier, contextTier, key,
    history: [], busy: false, createdAt: Date.now(), lastUsed: Date.now(),
    pending: new Map(), issued: [], turn: null, onDelta: null,
    totals: newTotals(), cur: newTotals(), context: null, actualModel: undefined,
  };
  entry.session = await client.createSession({
    model: backendModel,
    events: { streaming: true },
    inference: { ...(effort && { reasoningEffort: effort }), ...(contextTier && { contextTier }) },
    permissions: { onRequest: approveAll },
    // Only the client's own tools are exposed; Copilot's built-in shell/file tools stay off.
    tools: { definitions: toolsFromRequest(entry, tools), availableTools: ["custom:*"] },
    ...(system && { systemMessage: { mode: "replace", content: system } }),
    ...(!SDK_COMPACTION && { state: { infiniteSessions: INFINITE_SESSIONS_OFF } }),
  });
  entry.session.on((e) => {
    if (e.type === "session.compaction_start") onCompactionStart(entry, e.data);
    else if (e.type === "session.compaction_complete") {
      const d = e.data;
      log(dim(`  Copilot compaction ${d.outcome ?? (d.success ? "applied" : "failed")} in session ${short(entry.session.sessionId)}${d.messagesRemoved ? ` (${d.messagesRemoved} messages summarized)` : ""}`));
    } else if (e.type === "session.truncation") {
      const d = e.data;
      log(yellow(`  Copilot truncated session ${short(entry.session.sessionId)}: ${d.messagesRemovedDuringTruncation} messages, ${n(d.tokensRemovedDuringTruncation)} tokens`));
    } else if (e.type === "assistant.message_delta") entry.onDelta?.(e.data.deltaContent);
    else if (e.type === "assistant.reasoning_delta") entry.onReasoning?.(e.data.reasoningId, e.data.deltaContent, false);
    else if (e.type === "assistant.reasoning") entry.onReasoning?.(e.data.reasoningId, e.data.content, true);
    else if (e.type === "session.usage_info") entry.context = e.data;
    else if (e.type === "assistant.usage") {
      const d = e.data, cached = d.cacheReadTokens ?? 0;
      entry.actualModel = d.model ?? entry.actualModel;
      for (const t of [entry.totals, entry.cur]) {
        t.api_calls++;
        // inputTokens already includes the cache reads (in - cached == the session's window reading).
        t.prompt_tokens += d.inputTokens ?? 0;
        t.completion_tokens += d.outputTokens ?? 0;
        t.cached_tokens += cached;
        // One request can make several upstream calls (Fusion routing, internal steps), so the sums
        // are billing totals, not a context size; the latest call is the fallback context size.
        t.last_prompt_tokens = d.inputTokens ?? 0;
        t.last_cached_tokens = cached;
        t.nano_aiu += d.copilotUsage?.totalNanoAiu ?? 0;
        t.cost_multiplier += d.cost ?? 0;
      }
      // Copilot's content filter blocked (or cut short) the reply. The runtime then supplies a
      // synthetic assistant message ("The model returned no content because the response was
      // blocked by content filtering."), which must not reach the client as an ordinary answer.
      if (entry.cur && (d.contentFilterTriggered || d.finishReason === "content_filter")) entry.cur.content_filter = true;
    }
  });
  // SessionConfig does not serialize fusionTier; switch through the runtime RPC
  // before the first turn so the requested preference is actually applied.
  if (fusionTier) {
    try {
      await entry.session.setFusionTier(fusionTier);
    } catch (error) {
      await entry.session.disconnect().catch(() => {});
      throw error;
    }
  }
  entries.push(entry);
  return entry;
}

// ---------- HTTP helpers ----------
const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
const requestMeta = new WeakMap();
const err = (res, status, message, type = "invalid_request_error") => {
  const meta = requestMeta.get(res);
  if (meta?.isChat) {
    usageLog({
      type: "error", model: meta.model, status, code: type, message: safeErrorMessage(message),
      duration_ms: Date.now() - meta.started, session_key: meta.sessionKey || null,
    });
  }
  return json(res, status, { error: { message, type } });
};
async function readBody(req) {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}

// ---------- native image generation (one-shot, never shared with chat) ----------
// Node 20 has no zlib.crc32. Use the native function when available.
const crc32 = zlib.crc32 ?? (() => {
  const table = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (-(value & 1) & 0xedb88320);
    return value;
  });
  return (bytes) => {
    let value = -1;
    for (const byte of bytes) value = (value >>> 8) ^ table[(value ^ byte) & 255];
    return (value ^ -1) >>> 0;
  };
})();
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_MAX_PIXELS = 16 * 1024 * 1024;
const PNG_MAX_SCANLINE_BYTES = 64 * 1024 * 1024;
const PNG_FORMATS = new Map([[0, [1, 1, 2, 4, 8, 16]], [2, [3, 8, 16]], [3, [1, 1, 2, 4, 8]],
  [4, [2, 8, 16]], [6, [4, 8, 16]]]); // channels followed by permitted bit depths
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

function paeth(left, above, upperLeft) {
  const a = Math.abs(above - upperLeft), b = Math.abs(left - upperLeft), c = Math.abs(left + above - 2 * upperLeft);
  return a <= b && a <= c ? left : b <= c ? above : upperLeft;
}

function validPng(bytes) {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString("latin1", 12, 16) !== "IHDR") return false;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const [depth, color, compression, filterMethod, interlace] = bytes.subarray(24, 29);
  const format = PNG_FORMATS.get(color);
  if (!width || !height || width > 8192 || height > 8192 || width * height > PNG_MAX_PIXELS ||
      !format?.slice(1).includes(depth) || compression !== 0 || filterMethod !== 0 || interlace > 1) return false;
  const bitsPerPixel = format[0] * depth, stride = Math.ceil(bitsPerPixel / 8);
  const passes = [];
  let expected = 0;
  for (const [x, y, dx, dy] of interlace ? ADAM7 : [[0, 0, 1, 1]]) {
    const w = Math.ceil((width - x) / dx), h = Math.ceil((height - y) / dy);
    if (w <= 0 || h <= 0) continue;
    const rowBytes = Math.ceil(w * bitsPerPixel / 8);
    passes.push({ w, h, rowBytes });
    expected += h * (1 + rowBytes);
  }
  if (expected > PNG_MAX_SCANLINE_BYTES) return false;

  let paletteSize = 0, transparency = false, compressed, length = 0;
  let copying = false, hasData = false, afterData = false, ended = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset), start = offset + 8, end = start + size;
    if (end + 4 > bytes.length) return false;
    const type = bytes.toString("latin1", offset + 4, start);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false;
    if (hasData && type !== "IDAT") afterData = true;
    if (type === "IHDR") {
      if (offset !== 8) return false;
    } else if (type === "PLTE") {
      if (hasData || paletteSize || transparency || color === 0 || color === 4 || !size || size % 3 || size > 768 ||
          (color === 3 && size / 3 > 2 ** depth)) return false;
      paletteSize = size / 3;
    } else if (type === "tRNS") {
      if (hasData || transparency || !(color === 0 && size === 2 || color === 2 && size === 6 ||
          color === 3 && size > 0 && size <= paletteSize)) return false;
      transparency = true;
    } else if (type === "IDAT") {
      if (afterData || (color === 3 && !paletteSize)) return false;
      hasData = true;
      if (size) {
        if (!compressed) compressed = bytes.subarray(start, end);
        else {
          // Never allocate an object for each IDAT; a PNG can contain many tiny chunks.
          if (!copying) {
            const first = compressed;
            compressed = Buffer.allocUnsafe(bytes.length);
            first.copy(compressed);
            copying = true;
          }
          bytes.copy(compressed, length, start, end);
        }
        length += size;
      }
    } else if (type === "IEND") {
      if (size || end + 4 !== bytes.length) return false;
      ended = true;
      break;
    } else if (type[0] < "a") return false; // unknown critical chunk; ancillary metadata is not decoded
    offset = end + 4;
  }
  if (!ended || !length) return false;

  let raw;
  try {
    const { buffer, engine } = zlib.inflateSync(compressed.subarray(0, length), { maxOutputLength: expected, info: true });
    if (buffer.length !== expected || engine.bytesWritten !== length) return false;
    raw = buffer;
  } catch { return false; }
  // Reconstruct scanlines in place. Each Adam7 pass has its own previous row.
  let offset = 0;
  for (const { w, h, rowBytes } of passes) {
    for (let row = 0; row < h; row++) {
      const filter = raw[offset++];
      if (filter > 4) return false;
      if (filter) {
        const previous = offset - rowBytes - 1;
        for (let i = 0; i < rowBytes; i++) {
          const left = i >= stride ? raw[offset + i - stride] : 0;
          const above = row ? raw[previous + i] : 0;
          const upperLeft = row && i >= stride ? raw[previous + i - stride] : 0;
          raw[offset + i] += filter === 1 ? left : filter === 2 ? above :
            filter === 3 ? (left + above) >>> 1 : paeth(left, above, upperLeft);
        }
      }
      if (color === 3) {
        const mask = (1 << depth) - 1;
        for (let i = 0; i < w; i++) {
          const bit = i * depth;
          if (((raw[offset + (bit >>> 3)] >>> (8 - depth - (bit & 7))) & mask) >= paletteSize) return false;
        }
      }
      offset += rowBytes;
    }
  }
  return true;
}
const IMAGE_TOOL = "image_generation";
const IMAGE_BODY_LIMIT = 16 * 1024;
const IMAGE_BODY_TIMEOUT_MS = 15_000;
const IMAGE_WRITE_TIMEOUT_MS = 30_000;
const IMAGE_PROMPT_LIMIT = 4000;
const IMAGE_TIMEOUT_MS = Number.isSafeInteger(TURN_TIMEOUT_MS) && TURN_TIMEOUT_MS > 0
  ? Math.min(TURN_TIMEOUT_MS, 600_000) : 600_000;
const IMAGE_CLEANUP_GRACE_MS = 750;
// The pinned SDK gives a killed child up to 10 seconds to exit.
const IMAGE_STOP_DEADLINE_MS = 11_000;
class ImageRuntimeSignedOut extends Error {}
let activeImage;

async function withinImageCleanup(work, ms) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Image cleanup deadline exceeded")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function releaseImage(job) {
  if (activeImage === job && job.responseDone && job.cleanupConfirmed) activeImage = undefined;
}

function imagePayload(result) {
  const contents = result?.contents;
  if (!Array.isArray(contents)) return;
  let image;
  for (const part of contents) {
    if (part?.type !== "image") continue;
    if (image) return;
    image = part;
  }
  if (!image) return;
  const { mimeType, data } = image;
  if (mimeType !== "image/png" || typeof data !== "string" || data.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3)) return;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > MAX_IMAGE_BYTES || bytes.toString("base64") !== data || !validPng(bytes)) return;
  return data;
}

// The image runtime gets only what it needs to start and sign in to Copilot: never the bridge's
// bearer key or whatever else the launching process happens to carry. Names match case-insensitively.
const IMAGE_ENV = /^(PATH|PATHEXT|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|SYSTEMROOT|WINDIR|COMSPEC|TMPDIR|TEMP|TMP|LANG|LC_[A-Z]+|XDG_CONFIG_HOME|XDG_CACHE_HOME|XDG_DATA_HOME|DBUS_SESSION_BUS_ADDRESS|NO_COLOR|NO_PROXY|HTTPS?_PROXY|ALL_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|COPILOT_HOME|COPILOT_CLI_PATH|COPILOT_GH_HOST|COPILOT_GITHUB_TOKEN|GH_TOKEN|GITHUB_TOKEN|GH_HOST|GH_CONFIG_DIR)$/i;
const imageRuntimeEnv = () => Object.fromEntries(Object.keys(process.env)
  .filter((name) => IMAGE_ENV.test(name)).map((name) => [name, process.env[name]]));

async function runImageSession(job, prompt, cancelled) {
  const { signal } = job.controller;
  let workspace, imageClient, startup, session, unsubscribe;
  let startedId, approvedId, result, completed, turnDone = false, acceptingTools = false;
  try {
    workspace = await mkdtemp(join(tmpdir(), "copilot-bridge-image-"));
    signal.throwIfAborted();
    // Own a killable runtime for this one-shot session; never reset the chat SDK client.
    imageClient = new CopilotClient({ mode: "coding-agent", runtime: RuntimeConnection.forSpawnedStdio({ env: imageRuntimeEnv() }) });
    startup = imageClient.start().finally(() => { startup = undefined; });
    await Promise.race([startup, cancelled]);
    signal.throwIfAborted();
    const { isAuthenticated } = await Promise.race([imageClient.getAuthStatus(), cancelled]);
    if (!isAuthenticated) throw new ImageRuntimeSignedOut();
    signal.throwIfAborted();
    session = await Promise.race([imageClient.createSession({
      model: "auto", workingDirectory: workspace, configDirectory: workspace,
      enableConfigDiscovery: false,
      instructions: { skipCustomInstructions: true },
      extensions: { enabled: false }, skills: { enabled: false },
      git: { enableHostGitOperations: false },
      hooks: { enableHostHooks: false, enableRepositoryHooks: false, directories: [] },
      state: { infiniteSessions: INFINITE_SESSIONS_OFF, memory: { enabled: false }, skipEmbeddingRetrieval: true,
        enableCrossSessionStore: false, maxImagesRetained: 1 },
      tools: { availableTools: [`builtin:${IMAGE_TOOL}`], imageGeneration: { enabled: true, saveToDisk: false } },
      permissions: { onRequest: ({ kind, toolName, toolCallId, args }) => {
        if (!acceptingTools || signal.aborted || kind !== "custom-tool" || toolName !== IMAGE_TOOL || !startedId || toolCallId !== startedId || approvedId ||
            !args || Object.keys(args).length !== 1 || typeof args.prompt !== "string" || !args.prompt.trim() || args.prompt.length > IMAGE_PROMPT_LIMIT) {
          return { kind: "reject" };
        }
        approvedId = toolCallId;
        return { kind: "approved" };
      } },
    }), cancelled]);
    signal.throwIfAborted();
    unsubscribe = session.on(({ type, data }) => {
      if (type === "tool.execution_start" && data?.toolName === IMAGE_TOOL && !startedId && typeof data.toolCallId === "string") {
        startedId = data.toolCallId;
      } else if (type === "tool.execution_complete" && approvedId && data?.toolCallId === approvedId && !completed) {
        completed = true;
        if (data.success === true) result = data.result;
      }
    });
    acceptingTools = true;
    await Promise.race([cancelled, session.sendAndWait({
      prompt: `Use your native Copilot image generation tool exactly once to render the following image description. Generate one image, not a text description. Do not use any other tool or write any file.\n\nImage description:\n${prompt}`,
    }, IMAGE_TIMEOUT_MS + 1000)]);
    turnDone = true;
    return imagePayload(result);
  } finally {
    acceptingTools = false;
    let escalated = false;
    const cleanup = (async () => {
      if (session) {
        await withinImageCleanup((async () => {
          unsubscribe?.();
          if (!turnDone) await session.abort();
          // Do not issue another RPC after a stalled abort has passed the grace period.
          if (!escalated) await session.disconnect();
        })(), IMAGE_CLEANUP_GRACE_MS).catch(() => { escalated = true; });
      }
      if (imageClient) {
        if (startup) {
          // A pending SDK start can still be resolving the binary path when first stopped.
          // Stop immediately, then confirm again after startup can no longer spawn a child.
          await Promise.allSettled([startup, imageClient.forceStop()]);
        }
        await imageClient.forceStop();
      }
      if (workspace) {
        try {
          await rm(workspace, { recursive: true, force: true });
        } catch (error) {
          // No child can still be running here. Keep the image slot quarantined, but
          // this terminal failure need not keep an otherwise idle bridge alive.
          job.workspaceRemovalFailed = true;
          throw error;
        }
      }
      job.cleanupConfirmed = true;
      releaseImage(job);
    });
    try {
      await withinImageCleanup(cleanup(), IMAGE_STOP_DEADLINE_MS);
    } catch (error) {
      if (!job.cleanupConfirmed) {
        // Both runtime stop and workspace removal must succeed. Pending cleanup can
        // still finish after the deadline; a rejected cleanup requires restart.
        job.unavailable = true;
        log(yellow("Image runtime cleanup could not be confirmed"));
      }
      throw error;
    }
  }
}

async function readImageBody(req) {
  let bytes = 0;
  const chunks = [];
  // Leave the socket open long enough to reply with 413 instead of resetting it.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > IMAGE_BODY_LIMIT) throw new RangeError("Image request body is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function generateImage(req, res) {
  const reject = (status, message, type) => {
    // Never drain an unbounded upload after rejecting it.
    if (!req.readableEnded) res.setHeader("connection", "close");
    return err(res, status, message, type);
  };
  if (stopping) return reject(503, "Bridge is stopping", "server_error");
  if (activeImage?.unavailable) return reject(503, "Image runtime is unavailable", "server_error");
  if (activeImage) return reject(429, "An image generation request is already in progress");
  // Preserve the optional bridge bearer. Require JSON to prevent browser simple POSTs and,
  // in unauthenticated mode, a loopback Host to reject DNS rebinding to the listener.
  if (!API_KEY && !/^(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?$/i.test(req.headers.host ?? "")) {
    return reject(403, "Image generation requires a loopback Host when no bridge API key is configured");
  }
  if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers["content-type"] ?? "")) {
    return reject(415, "Image generation requires application/json");
  }
  if (Number(req.headers["content-length"]) > IMAGE_BODY_LIMIT) {
    return reject(413, "Image request body is too large");
  }
  if (res.destroyed || req.socket.destroyed) return;

  const controller = new AbortController();
  const { signal } = controller;
  const cancelled = new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  // A single independent slot covers the inbound body, SDK/temporary workspace cleanup, and outbound flush.
  const job = activeImage = { controller, cleanupConfirmed: true, responseDone: false };
  let timer = setTimeout(() => controller.abort("body_timeout"), IMAGE_BODY_TIMEOUT_MS);
  let writeTimer;
  const onResponseDone = () => {
    res.off("finish", onResponseDone);
    res.off("close", onResponseDone);
    req.socket.off("close", onResponseDone);
    clearTimeout(writeTimer);
    if (!res.writableFinished) controller.abort("client_closed");
    job.responseDone = true;
    releaseImage(job);
  };
  res.once("finish", onResponseDone);
  res.once("close", onResponseDone);
  // Node may omit response close for queued HTTP/1.1 responses.
  req.socket.once("close", onResponseDone);
  try {
    let body;
    try {
      body = await Promise.race([readImageBody(req), cancelled]);
    } catch (error) {
      if (signal.aborted) throw error;
      if (res.destroyed || req.socket.destroyed) return;
      if (error instanceof RangeError) return reject(413, "Image request body is too large");
      return reject(400, "Expected a JSON request body");
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => key !== "prompt" && key !== "n" && key !== "response_format") ||
        (Object.hasOwn(body, "n") && body.n !== 1) ||
        (Object.hasOwn(body, "response_format") && body.response_format !== "b64_json")) {
      return reject(400, "Only prompt, n=1 and response_format=b64_json are supported");
    }
    const { prompt } = body;
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > IMAGE_PROMPT_LIMIT) {
      return reject(400, `A non-empty prompt of at most ${IMAGE_PROMPT_LIMIT} UTF-16 code units is required`);
    }
    signal.throwIfAborted();
    if (res.destroyed || req.socket.destroyed) return;
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort("timeout"), IMAGE_TIMEOUT_MS);
    job.cleanupConfirmed = false;
    const work = job.work = runImageSession(job, prompt, cancelled);
    const output = await Promise.race([work, cancelled]);
    if (res.destroyed || req.socket.destroyed) return;
    if (!output) return reject(502, "Copilot did not return a valid generated image", "server_error");
    return json(res, 200, { created: Math.floor(Date.now() / 1000), data: [{ b64_json: output }] }, { "cache-control": "no-store" });
  } catch (error) {
    if (res.destroyed || req.socket.destroyed || signal.reason === "client_closed") return;
    if (signal.reason === "shutdown") return reject(503, "Bridge is stopping", "server_error");
    if (signal.reason === "body_timeout") return reject(408, "Image request body timed out");
    if (signal.reason === "timeout") return reject(504, "Copilot image generation timed out", "server_error");
    if (error instanceof ImageRuntimeSignedOut) {
      return reject(502, "Copilot SDK runtime is not signed in; check the bridge process credentials and PATH", "server_error");
    }
    return reject(502, "Copilot image generation failed", "server_error");
  } finally {
    clearTimeout(timer);
    if (!job.responseDone) {
      writeTimer = setTimeout(() => req.socket.destroy(), IMAGE_WRITE_TIMEOUT_MS).unref();
    }
  }
}

// ---------- model catalog ----------
let catalogCache, catalogPending;
async function catalog() {
  if (catalogCache && Date.now() - catalogCache.at < 5 * 60_000) return catalogCache.value;
  // Concurrent requests (several agent sessions) share one refresh instead of each opening a probe session.
  catalogPending ??= loadCatalog().finally(() => { catalogPending = undefined; });
  return catalogPending;
}
async function loadCatalog() {
  // Fusion/Auto tiers are only discoverable through a session, so use a throwaway one.
  const [models, session] = await Promise.all([client.listModels(), client.createSession({ permissions: { onRequest: approveAll } })]);
  let auto;
  try {
    auto = (await session.rpc.model.list()).auto;
  } finally {
    await session.disconnect().catch(() => {});
  }
  const fusionTiers = (auto?.tiers ?? [])
    .filter((t) => t.fusionTier)
    .map((t) => ({
      id: t.fusionTier, name: t.displayName, description: t.description,
      enabled: t.status?.enabled !== false, default: t.id === auto.defaultTier, promo: t.billing?.promo?.message,
    }));
  const data = models.map((m) => {
    const c = m.capabilities ?? {}, lim = c.limits ?? {}, sup = c.supports ?? {};
    // `auto` may route to any model, and the runtime enforces a smaller budget there than the
    // per-model catalog advertises, so it gets the configured safe window.
    const ctx = m.id === "auto" ? AUTO_CONTEXT_WINDOW : lim.max_context_window_tokens || undefined;
    const tiers = contextTiers(m);
    return {
      id: m.id, object: "model", created: 0, owned_by: m.vendor ?? "github-copilot", name: m.name,
      context_window: ctx, context_length: ctx,
      max_output_tokens: lim.max_output_tokens,
      capabilities: { streaming: sup.streaming, tool_calls: sup.tool_calls, vision: sup.vision, structured_outputs: sup.structured_outputs },
      reasoning_efforts: m.supportedReasoningEfforts ?? [],
      default_reasoning_effort: m.defaultReasoningEffort,
      enabled: m.policy?.state ? m.policy.state === "enabled" : true,
      price_category: m.modelPickerPriceCategory,
      ...(m.id === "auto" && { fusion_tiers: fusionTiers }),
      ...(tiers && { context_tiers: tiers }),
      ...(pricingOf(m.billing?.tokenPrices) && { pricing: pricingOf(m.billing.tokenPrices) }),
      ...(pricingOf(m.billing?.tokenPrices?.longContext) && { long_context_pricing: pricingOf({ batchSize: m.billing.tokenPrices.batchSize, ...m.billing.tokenPrices.longContext }) }),
    };
  });
  // Context size (Copilot's "100K / 1M" picker). Hermes shows a "Large context" switch on a model
  // whose provider also lists `<model>-900k` (the suffix is fixed by Hermes, whatever the real
  // window), so a model with a size choice is listed as two entries instead of one per size:
  // the base ID runs the default (smaller) tier, `<model>-900k` the long tier.
  for (const base of data) {
    const [small, long] = base.context_tiers ?? [];
    if (!small || !long) continue;
    base.context_window = base.context_length = small.context_window;
    base.context_tier = small.id;
    data.push({
      ...base, context_tiers: undefined, id: `${base.id}${LONG_CONTEXT_SUFFIX}`, name: `${base.name} (${long.label})`,
      context_window: long.context_window, context_length: long.context_window,
      underlying_model: base.id, context_tier: long.id,
      ...(base.long_context_pricing && { pricing: base.long_context_pricing }),
    });
  }
  for (const m of data) delete m.long_context_pricing;
  // OpenAI model pickers (including Hermes) only see top-level model IDs.
  const autoModel = data.find((m) => m.id === "auto");
  if (autoModel) {
    for (const tier of fusionTiers.filter((t) => t.enabled)) {
      const id = tier.id === "standard" ? "fusion" : `fusion-${tier.id}`;
      if (data.some((m) => m.id === id)) continue;
      data.push({
        ...autoModel, id, name: tier.id === "standard" ? "Fusion" : `Fusion ${tier.name}`,
        underlying_model: "auto", fusion_tier: tier.id,
        description: tier.description, enabled: autoModel.enabled && tier.enabled,
      });
      // Context size choice: `<fusion id>-900k` is the long tier; the plain id stays on the default one.
      if (FUSION_LONG_CONTEXT_TIERS.includes(tier.id)) {
        const variant = data.find((m) => m.id === id);
        variant.context_tier = "default"; // switch off = the default tier, as for the per-model entries
        data.push({
          ...variant, id: `${id}${LONG_CONTEXT_SUFFIX}`, name: `${variant.name} (${sizeLabel(FUSION_LONG_CONTEXT_WINDOW)})`,
          context_window: FUSION_LONG_CONTEXT_WINDOW, context_length: FUSION_LONG_CONTEXT_WINDOW, context_tier: "long_context",
        });
      }
    }
  }
  catalogCache = { at: Date.now(), value: { data, fusionTiers } };
  return catalogCache.value;
}

// Copilot publishes per-tier prompt budgets in billing.tokenPrices (`longContext` = the 1M tier).
// Sessions without an explicit tier run on the long tier, so the base model ID keeps that behavior.
// OpenRouter-style `pricing` (USD per token, as strings) from Copilot's token prices, which are AI
// units per `batchSize` tokens; 1 AIU = US$0.01. Model pickers (Hermes desktop) show it per million.
const USD_PER_AIU = 0.01;
function pricingOf(tp) {
  if (!tp) return undefined;
  const input = Number(tp.inputPrice), output = Number(tp.outputPrice);
  const batchSize = Number(tp.batchSize ?? 1_000_000);
  if (![input, output, batchSize].every(Number.isFinite) || input < 0 || output < 0 || batchSize <= 0) return undefined;
  const per = (aiu) => {
    const value = Number(aiu) * USD_PER_AIU / batchSize;
    return Number.isFinite(value) && value >= 0 ? String(value) : undefined;
  };
  const prompt = per(input), completion = per(output);
  if (prompt === undefined || completion === undefined) return undefined;
  const out = { prompt, completion };
  const read = tp.cacheReadPrice ?? tp.cachePrice;
  if (read != null && per(read) !== undefined) out.input_cache_read = per(read);
  if (tp.cacheWritePrice != null && per(tp.cacheWritePrice) !== undefined) out.input_cache_write = per(tp.cacheWritePrice);
  return out;
}
const sizeLabel = (t) => (t >= 850_000 ? `${Math.round(t / 1e6)}M` : `${Math.round(t / 1e3)}K`);
function contextTiers(m) {
  const tp = m.billing?.tokenPrices, lim = m.capabilities?.limits ?? {};
  const small = tp?.maxPromptTokens ?? tp?.contextMax;
  const longPrompt = tp?.longContext?.maxPromptTokens ?? tp?.longContext?.contextMax;
  if (m.id === "auto" || !small || !longPrompt || longPrompt <= small) return undefined;
  // The long tier's enforced limit is not in the catalog: on identical limits (936k prompt, 1M
  // window, 128k output) Haiku ran with 872k and Sonnet with 936k. Window minus output is the
  // lowest seen, so advertise that - clients compact slightly early instead of overflowing.
  const room = lim.max_context_window_tokens && lim.max_output_tokens ? lim.max_context_window_tokens - lim.max_output_tokens : Infinity;
  return [
    { id: "default", context_window: small, label: sizeLabel(small) },
    { id: "long_context", context_window: Math.min(longPrompt, room), label: sizeLabel(longPrompt) },
  ].map((t) => ({ ...t, model: t.id === "default" ? m.id : `${m.id}${LONG_CONTEXT_SUFFIX}` }));
}

async function models(res, id) {
  const { data } = await catalog();
  if (id) {
    const m = data.find((x) => x.id === id);
    return m ? json(res, 200, m) : err(res, 404, `Model '${id}' not found`);
  }
  json(res, 200, { object: "list", data });
}

// IDs from 1.1.x (`<model>-100k`/`-200k`/`-272k`/`-1m`, `fusion-200k`/`fusion-1m`) are no longer
// listed but still accepted, so saved picks and running chats keep working: a size label that
// matches the long tier maps to `<model>-900k`, any other size label to the base (default tier).
function legacyModel(data, model) {
  const m = /^(.+)-(\d+)([km])$/.exec(model);
  if (!m || model.endsWith(LONG_CONTEXT_SUFFIX)) return undefined;
  const base = data.find((x) => x.id === m[1]);
  if (!base) return undefined;
  const long = data.find((x) => x.id === `${m[1]}${LONG_CONTEXT_SUFFIX}`);
  return m[3] === "m" ? long : base.context_tier || long ? base : undefined;
}

// ---------- chat completions ----------
async function chat(req, res) {
  const started = Date.now();
  const body = await readBody(req);
  const model = body.model ?? DEFAULT_MODEL;
  const key = sessionKey(body.session_key ?? req.headers["x-session-key"]);
  const meta = requestMeta.get(res);
  if (meta) { meta.model = model; meta.sessionKey = key; }
  if (!Array.isArray(body.messages)) return err(res, 400, "'messages' is required");
  const { system, convo } = splitMessages(body.messages);
  if (!convo.length) return err(res, 400, "at least one non-system message is required");

  // Extensions: `reasoning_effort` (OpenAI-standard), `fusion_tier` (Auto/Fusion models only) and
  // `context_tier` ("default" | "long_context", for models that offer a context size choice).
  let effort = body.reasoning_effort ?? undefined;
  let fusionTier = body.fusion_tier ?? undefined;
  let contextTier = body.context_tier ?? undefined;
  let backendModel = model;
  const explicit = effort !== undefined || fusionTier !== undefined || contextTier !== undefined || model === "fusion" || model.startsWith("fusion-") || /-\d+[km]$/.test(model);
  const { data, fusionTiers } = await catalog();
  const info = data.find((m) => m.id === model) ?? legacyModel(data, model);
  if (!info && explicit) return err(res, 404, `Model '${model}' not found`);
  if (info) {
    if (info.underlying_model || info.context_tier) {
      if (!info.enabled) return err(res, 400, `Model '${model}' is disabled`);
      if (info.fusion_tier) {
        if (fusionTier !== undefined && fusionTier !== info.fusion_tier)
          return err(res, 400, `Model '${model}' requires fusion_tier '${info.fusion_tier}'`);
        fusionTier = info.fusion_tier;
      }
      if (info.context_tier) {
        if (contextTier !== undefined && contextTier !== info.context_tier)
          return err(res, 400, `Model '${model}' requires context_tier '${info.context_tier}'`);
        contextTier = info.context_tier;
      }
      backendModel = info.underlying_model ?? info.id;
    }
    if (contextTier !== undefined && !CONTEXT_TIERS.includes(contextTier))
      return err(res, 400, `invalid context_tier '${contextTier}'; expected one of: ${CONTEXT_TIERS.join(", ")}`);
    if (contextTier !== undefined && !info.context_tier && !info.context_tiers)
      return err(res, 400, `Model '${model}' has no context size choice, so context_tier is not supported`);
    if (effort !== undefined && !KNOWN_EFFORTS.includes(effort))
      return err(res, 400, `invalid reasoning_effort '${effort}'; expected one of: ${KNOWN_EFFORTS.join(", ")}`);
    // Agents send one effort for every model; an effort this model can't use is ignored, not an error.
    if (effort !== undefined && !info.reasoning_efforts.includes(effort)) {
      log(dim(`  ignoring reasoning_effort=${effort}: '${model}' supports ${info.reasoning_efforts.join(", ") || "none"}`));
      effort = undefined;
    }
    if (fusionTier !== undefined && (backendModel !== "auto" || !fusionTiers.some((t) => t.id === fusionTier)))
      return err(res, 400, `fusion_tier applies to model 'auto' and must be one of: ${fusionTiers.map((t) => t.id).join(", ")}`);
  }
  const tools = (body.tools ?? []).filter((t) => t.type === "function" && t.function?.name);
  // The tool set is fixed per Copilot session, so it is part of the session identity.
  const toolSig = tools.map((t) => `${t.function.name}:${JSON.stringify(t.function.parameters ?? {})}`).join(";");
  const opts = `${effort ?? ""}|${fusionTier ?? ""}|${contextTier ?? ""}|${toolSig}`;

  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta, finish = null, extra = {}) => ({
    id, object: "chat.completion.chunk", created, model,
    choices: [{ index: 0, delta, finish_reason: finish }], ...extra,
  });

  const found = await acquireEntry(model, system, convo, opts, key);
  let entry = found.entry;
  const reused = !!entry;
  if (entry) entry.busy = true; // claim immediately so a concurrent request can't take it too
  const toSend = reused ? convo.slice(entry.history.length) : convo;
  // Tool results can only be handed to a live session that is waiting for them. Without one,
  // the whole transcript (including tool calls/results) is replayed as text in a new session.
  const toolResults = reused ? toSend.filter((m) => m.role === "tool") : [];
  const imageCount = toSend.reduce((s, m) => s + m.images.length, 0);
  let turn;
  try {
    if (imageCount && model !== "auto") {
      const info = (await catalog()).data.find((m) => m.id === model);
      if (info?.capabilities.vision === false) throw Object.assign(new Error(`Model '${model}' does not support image input`), { status: 400 });
    }
    // Resolve images before creating a session so bad URLs fail fast with a 400.
    turn = toolResults.length ? null : await buildTurn(toSend);
    entry ??= await createEntry({ model, backendModel, system, opts, effort, fusionTier, contextTier, tools, key });
  } catch (e) {
    if (entry) entry.busy = false;
    throw e;
  }
  entry.busy = true;
  if (!reused && found.closest && convo.length > 1) {
    log(dim(`  not continuing session ${short(found.closest.session.sessionId)}${key ? " (same conversation)" : ""}: ${found.reason}`));
    usageLog({
      type: "session_break", reason: found.reason.replace(/\s*\([^)]*\)/g, "").slice(0, 200),
      same_conversation: !!key, model, session_key: key || null,
    });
  }
  // A new session for a keyed conversation replaces its older ones: those can't be continued any
  // more (the client moved on, e.g. compacted), so don't keep them alive until the TTL.
  if (key && !reused)
    for (const old of [...entries]) {
      if (old === entry || old.key !== key || old.busy) continue;
      log(dim(`  dropping superseded session ${short(old.session.sessionId)} of the same conversation`));
      dropEntry(old);
    }
  entry.cur = newTotals();
  const sid = short(entry.session.sessionId);
  log(
    cyan("→"), `chat model=${model}`, effort ? `effort=${effort}` : "", fusionTier ? `fusion=${fusionTier}` : "", contextTier ? `context=${contextTier}` : "",
    `msgs=${body.messages.length} tools=${tools.length}${imageCount ? ` images=${imageCount}` : ""}${body.stream ? " stream" : ""}`,
    reused ? green(`session ${sid} (continued, +${toSend.length} msg)`) : yellow(`session ${sid} (new)`),
    key ? dim(`key=${key.slice(0, 28)}`) : "",
  );

  let aborted = false;
  res.on("close", () => {
    if (res.writableFinished || aborted) return;
    aborted = true;
    log(red("✗"), `client disconnected, dropping session ${sid}`);
    dropEntry(entry);
  });

  let sentText = "";
  const stream = !!body.stream;
  // Headers go out on the first streamed byte or after STREAM_HEADER_DELAY_MS, whichever is first.
  let headerTimer;
  const openStream = () => {
    clearTimeout(headerTimer);
    if (res.headersSent || !res.writable) return;
    res.writeHead(200, {
      "content-type": "text/event-stream", "cache-control": "no-cache",
      "x-copilot-session-id": entry.session.sessionId, "x-copilot-session-reused": String(reused), "x-copilot-messages-sent": String(toSend.length),
    });
    res.write(`data: ${JSON.stringify(chunk({ role: "assistant" }))}\n\n`);
  };
  const write = (o) => { openStream(); return res.writable && res.write(`data: ${JSON.stringify(o)}\n\n`); };
  if (stream) headerTimer = setTimeout(openStream, STREAM_HEADER_DELAY_MS);
  entry.onDelta = (c) => {
    sentText += c;
    if (stream) write(chunk({ content: c }));
  };
  // Thinking is sent as `reasoning_content` (DeepSeek-style field Hermes, Open WebUI etc. render
  // as a thinking block). Deltas stream live; a complete `assistant.reasoning` event only adds
  // whatever wasn't streamed (some models send no deltas).
  let reasoning = "";
  const seen = new Map();
  entry.onReasoning = (rid, text, complete) => {
    if (!EMIT_REASONING || !text) return;
    const prev = seen.get(rid) ?? "";
    const add = complete ? (text.startsWith(prev) ? text.slice(prev.length) : prev ? "" : text) : text;
    if (!add) return;
    const piece = (!seen.has(rid) && reasoning ? "\n\n" : "") + add;
    seen.set(rid, prev + add);
    reasoning += piece;
    if (stream) write(chunk({ reasoning_content: piece }));
  };

  try {
    if (toolResults.length) {
      entry.issued = [];
      for (const m of toolResults) {
        entry.pending.get(m.toolCallId)?.(m.content);
        entry.pending.delete(m.toolCallId);
      }
    } else {
      startTurn(entry, turn.prompt, turn.attachments);
    }
    const outcome = await takeOutcome(entry);
    if (outcome.type === "error") throw outcome.error;
    if (aborted) return;

    // A filtered turn is reported the OpenAI way (finish_reason "content_filter") so clients treat
    // it as a refusal: not stored as the model's answer, and not retried as an empty reply. The
    // explanation stays in `content`.
    const filtered = outcome.type !== "tool_calls" && !!entry.cur.content_filter;
    const finishReason = outcome.type === "tool_calls" ? "tool_calls" : filtered ? "content_filter" : "stop";
    const content = outcome.type === "final" ? outcome.content : sentText;
    // Some Fusion-routed turns provide only the final message, with no deltas.
    if (stream && !sentText && content) {
      sentText = content;
      write(chunk({ content }));
    }
    const toolCalls = outcome.type === "tool_calls"
      ? outcome.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } }))
      : undefined;
    entry.issued = toolCalls ? toolCalls.map((c) => c.id) : [];
    entry.history = [
      ...convo,
      { role: "assistant", content: (stream ? sentText : content).trim(), calls: toolCalls?.map((c) => ({ id: c.id, name: c.function.name, args: c.function.arguments })) ?? [], toolCallId: "", images: [] },
    ];
    entry.lastUsed = Date.now();
    entry.totals.requests++;

    const cur = entry.cur;
    // Report how full the context window is, not the billed sum: one request can make several
    // upstream calls (Fusion routing, internal steps), and Hermes sizes compaction from
    // usage.prompt_tokens. Copilot's own window reading wins; else the latest upstream call.
    const promptTokens = entry.context?.currentTokens || (cur.last_prompt_tokens ?? cur.prompt_tokens);
    const usage = {
      prompt_tokens: promptTokens, completion_tokens: cur.completion_tokens, total_tokens: promptTokens + cur.completion_tokens,
      prompt_tokens_details: { cached_tokens: Math.min(cur.last_cached_tokens ?? cur.cached_tokens, promptTokens) },
      // Copilot's billed AI units for this request (1 AIU = US$0.01); clients that price from
      // `usage` (Hermes) read it here, since `x_copilot` is not part of the usage object.
      ai_units: cur.nano_aiu / 1e9,
    };
    const ms = Date.now() - started;
    const x_copilot = {
      session_id: entry.session.sessionId, session_reused: reused, messages_sent: toSend.length,
      model: entry.actualModel ?? model, duration_ms: ms, ...(filtered && { content_filter: true }),
      request: totalsOut(cur), session: totalsOut(entry.totals), context: contextOut(entry.context),
    };

    if (stream) {
      if (toolCalls) write(chunk({ tool_calls: toolCalls.map((c, index) => ({ index, ...c })) }));
      write(chunk({}, finishReason, { x_copilot }));
      if (body.stream_options?.include_usage) write({ id, object: "chat.completion.chunk", created, model, choices: [], usage, x_copilot });
      res.end("data: [DONE]\n\n");
    } else {
      json(res, 200, {
        id, object: "chat.completion", created, model,
        choices: [{ index: 0, message: { role: "assistant", content: content || (toolCalls ? null : ""), ...(reasoning && { reasoning_content: reasoning }), ...(toolCalls && { tool_calls: toolCalls }) }, finish_reason: finishReason }],
        usage, x_copilot,
      }, {
        "x-copilot-session-id": entry.session.sessionId, "x-copilot-session-reused": String(reused), "x-copilot-messages-sent": String(toSend.length),
        "x-copilot-ai-units": String(cur.nano_aiu / 1e9), "x-copilot-context-used": String(entry.context?.currentTokens ?? ""),
      });
    }

    const ctx = entry.context;
    log(
      green("←"), `200 ${sid} ${finishReason}${toolCalls ? `(${toolCalls.map((c) => c.function.name).join(",")})` : ""}`,
      `${(ms / 1000).toFixed(1)}s`, `model=${entry.actualModel ?? model}`,
      `in=${n(cur.prompt_tokens)} (cached ${n(cur.cached_tokens)}, ${cur.prompt_tokens ? Math.round((cur.cached_tokens / cur.prompt_tokens) * 100) : 0}%)`,
      `out=${n(cur.completion_tokens)}`, reasoning ? `think=${n(reasoning.length)} chars` : "", `cost=${aiu(cur.nano_aiu / 1e9)} AIU (x${cur.cost_multiplier})`,
      ctx ? `| ctx ${n(ctx.currentTokens)}/${n(ctx.tokenLimit)} (${Math.round((ctx.currentTokens / ctx.tokenLimit) * 100)}%)` : "",
      `| session: ${entry.totals.requests} req, ${aiu(entry.totals.nano_aiu / 1e9)} AIU`,
    );
    usageLog({
      type: "request", model, actual_model: entry.actualModel ?? null, session: sid, session_key: entry.key || null,
      reused, stream, finish_reason: finishReason, tool_calls: toolCalls?.length ?? 0, duration_ms: ms,
      prompt_tokens: cur.prompt_tokens, completion_tokens: cur.completion_tokens, cached_tokens: cur.cached_tokens,
      context_used: ctx?.currentTokens ?? null, context_limit: entry.context?.tokenLimit ?? null,
      ai_units: cur.nano_aiu / 1e9, cost_multiplier: cur.cost_multiplier, messages_sent: toSend.length,
      content_filter: !!filtered,
    });
    if (filtered) {
      // The Copilot session now holds the synthetic message, which the client won't keep, so the
      // session can't be continued: drop it instead of leaving it to the idle timeout.
      log(red("  blocked by Copilot's content filter;"), `dropping session ${sid}`);
      dropEntry(entry);
    }
  } catch (e) {
    // A failed turn leaves the session in an unknown state; drop it.
    dropEntry(entry);
    throw e;
  } finally {
    clearTimeout(headerTimer);
    entry.onDelta = null;
    entry.onReasoning = null;
    entry.busy = false;
  }
}

let lastRequest = Date.now(), inFlight = 0;
const responsesBySocket = new WeakMap();
const server = http.createServer(async (req, res) => {
  lastRequest = Date.now();
  inFlight++;
  const pending = responsesBySocket.get(req.socket);
  const onResponseDone = () => {
    if (!pending.delete(onResponseDone)) return;
    res.off("finish", onResponseDone);
    res.off("close", onResponseDone);
    inFlight--;
    lastRequest = Date.now();
  };
  pending.add(onResponseDone);
  res.once("finish", onResponseDone);
  res.once("close", onResponseDone);
  requestMeta.set(res, { started: Date.now(), isChat: false, model: null, sessionKey: "" });
  try {
    const path = new URL(req.url, "http://x").pathname.replace(/\/+$/, "");
    const meta = requestMeta.get(res);
    if (meta) meta.isChat = req.method === "POST" && path === "/v1/chat/completions";
    const isImage = req.method === "POST" && path === "/v1/images/generations";
    if (API_KEY && req.headers.authorization !== `Bearer ${API_KEY}`) {
      if (isImage) res.setHeader("connection", "close");
      return err(res, 401, "Invalid API key");
    }
    if (isImage) return await generateImage(req, res);
    await clientReady;
    if (req.method === "GET" && path === "/v1/models") return await models(res);
    if (req.method === "GET" && path.startsWith("/v1/models/")) return await models(res, decodeURIComponent(path.slice(11)));
    if (req.method === "GET" && path === "/v1/sessions") return json(res, 200, { object: "list", bridge_version: VERSION, data: entries.map(sessionInfo) });
    if (req.method === "GET" && path.startsWith("/v1/sessions/")) {
      const e = entries.find((x) => x.session.sessionId === path.slice(13));
      return e ? json(res, 200, { ...sessionInfo(e), runtime_model: await e.session.rpc.model.getCurrent() }) : err(res, 404, "Session not found");
    }
    if (req.method === "POST" && path === "/v1/chat/completions") return await chat(req, res);
    err(res, 404, `Unknown route ${req.method} ${path}`);
  } catch (e) {
    log(red("✗"), `error: ${e?.message ?? e}`);
    let message = String(e?.message ?? e), status = e?.status, code;
    // Copilot's "prompt budget" wording isn't recognised by agents' overflow detection; rephrase it the
    // OpenAI way (400 + context_length_exceeded + "maximum context length is N") so they compact.
    const over = /prompt budget[^(]*\((\d+) tokens; limit (\d+)\)/i.exec(message);
    if (over) {
      status = 400; code = "context_length_exceeded";
      message = `This model's maximum context length is ${over[2]} tokens. However, your messages resulted in ${over[1]} tokens. Please reduce the length of the messages. (${message})`;
    }
    const error = { message, type: status ? "invalid_request_error" : "server_error", ...(code && { code }) };
    const meta = requestMeta.get(res);
    if (meta?.isChat) {
      usageLog({
        type: "error", model: meta.model, status: status ?? 500, code: code ?? error.type,
        message: safeErrorMessage(message), duration_ms: Date.now() - meta.started, session_key: meta.sessionKey || null,
      });
    }
    if (!res.headersSent) json(res, status ?? 500, { error });
    // Mid-stream failure: send an SSE error event (OpenAI SDKs raise it) instead of a bare close.
    else if (res.writable) res.end(`data: ${JSON.stringify({ error })}\n\n`);
    else res.end();
  }
});
// Older Node versions can omit response "close" for a queued HTTP/1.1 response.
server.on("connection", (socket) => {
  const pending = new Set();
  responsesBySocket.set(socket, pending);
  socket.once("close", () => { for (const complete of pending) complete(); });
});
server.on("error", (e) => {
  // Another bridge instance (e.g. started by a parallel Hermes process) already owns the port.
  if (e.code === "EADDRINUSE") { console.error(`port ${PORT} already in use; another bridge is serving it`); process.exit(3); }
  throw e;
});
server.listen(PORT, "127.0.0.1", function () {
  clientReady = client.start();
  clientReady.then(() => {
    console.log(`OpenAI-compatible API on http://127.0.0.1:${this.address().port}/v1`);
    log(dim("session lifecycle, tokens, cache hits, cost (AIU) and context usage are logged per request"));
  }, (e) => {
    if (stopping) return;
    console.error(`Copilot client failed to start: ${e?.message ?? e}`);
    if (activeImage) shutdown("Chat startup failure", 1);
    else process.exit(1);
  });
});
if (IDLE_EXIT_MS > 0) {
  setInterval(() => {
    const imageIdle = !activeImage || (activeImage.responseDone && activeImage.workspaceRemovalFailed);
    if (inFlight === 0 && imageIdle && !entries.some((e) => e.busy) && Date.now() - lastRequest > IDLE_EXIT_MS) {
      log(yellow(`idle for ${Math.round(IDLE_EXIT_MS / 60000)} min, exiting`));
      shutdown("idle");
    }
  }, 30_000).unref();
}

// Graceful stop, but never hang: client.stop() can block on sessions parked waiting for tool
// results, so cap it at 3 s. A second Ctrl+C exits immediately.
let stopping = false;
const shutdown = (sig, exitCode = 0) => {
  if (stopping) process.exit(130);
  stopping = true;
  log(yellow(`${sig} received, stopping (press Ctrl+C again to force)…`));
  const image = activeImage;
  if (image) {
    server.close();
    image.controller.abort("shutdown");
  }
  const chatStopped = client.stop().catch(() => {});
  if (!image) {
    setTimeout(() => process.exit(exitCode), 3000).unref();
    chatStopped.finally(() => process.exit(exitCode));
    return;
  }
  const chatDrain = withinImageCleanup(chatStopped, 3000);
  setTimeout(() => process.exit(exitCode), IMAGE_STOP_DEADLINE_MS + 1000);
  Promise.allSettled([image.work, chatDrain]).then(() => process.exit(exitCode));
};
for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.on(sig, () => shutdown(sig));
