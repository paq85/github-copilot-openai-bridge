# GitHub Copilot → OpenAI bridge

OpenAI-compatible API for your GitHub Copilot subscription.

Using [Hermes Agent](https://github.com/NousResearch/hermes-agent)? Install the
[`hermes-plugin-github-copilot`](https://github.com/paq85/hermes-plugin-github-copilot) plugin
instead: one command, and it downloads, installs and runs a pinned release of this bridge for you.

A small Node.js server that exposes your GitHub Copilot access through
OpenAI-compatible APIs for chat completions and image generation, built on the
[Microsoft Copilot SDK for Node.js](https://github.com/microsoft/copilot-sdk) (`@microsoft/copilot-sdk`).
[Image generation](#image-generation) uses Copilot's native image tool and requires
an eligible, signed-in Copilot account.

The SDK installs its platform runtime via npm. The bridge runs it as a child process over
stdio by default to isolate native runtime crashes. To opt in to in-process hosting, set
`COPILOT_SDK_DEFAULT_CONNECTION=inprocess`.

It is designed for stateless, history-resending agent clients (such as Hermes
Agent): each conversation is mapped onto **one continuing Copilot session**, so
context and the provider's **prompt cache** are preserved between turns.

## Requirements

- Node.js 20.19 or later on Node 20, or Node.js 22.12 or later (Node 21 is not supported)
- The SDK publishes runtimes for Windows, macOS and Linux on x64 and arm64
- GitHub Copilot access, signed in via the Copilot CLI on this machine

## Quick start

```powershell
git clone https://github.com/paq85/github-copilot-openai-bridge.git
cd github-copilot-openai-bridge
.\run.ps1                              # installs deps if needed, serves http://127.0.0.1:8787/v1
.\run.ps1 -Port 9000 -Model auto -ApiKey secret
```

Or double-click / run `run.cmd`. Manually: `npm install && npm start`.

Point any OpenAI client at it; the API key can be any string unless
`BRIDGE_API_KEY` is set:

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello!"}]}'
```

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="anything")
print(client.chat.completions.create(model="auto",
      messages=[{"role": "user", "content": "Hi"}]).choices[0].message.content)
```

## Endpoints

| Method | Path                   | Notes                                              |
| ------ | ---------------------- | -------------------------------------------------- |
| GET    | `/v1/models`           | Rich model catalog (see below)                     |
| GET    | `/v1/models/{id}`      | A single model entry                               |
| POST   | `/v1/chat/completions` | `model`, `messages`, `stream`, `stream_options.include_usage`, `reasoning_effort`, `fusion_tier`, `context_tier` |
| POST   | `/v1/images/generations` | Generate one PNG with Copilot's native image tool |

### Image generation

```bash
curl --fail-with-body http://127.0.0.1:8787/v1/images/generations \
  -H 'content-type: application/json' \
  -d '{"prompt":"A watercolor fox in a misty pine forest"}'
```

The response contains `created` (Unix seconds) and one `data` entry with `b64_json`
(the PNG as base64). Send a non-blank `prompt` of at most 4,000 UTF-16 code units.
Optionally send `n: 1` or `response_format: "b64_json"`. Other fields, including
model, size, URL output, attachments, and streaming options, are not supported.
The request body is capped at 16 KiB. PNG output is capped at 20 MiB before base64
encoding, 8,192 pixels per side, 16,777,216 pixels total, and 64 MiB of inflated
scanlines. The bridge checks chunk checksums and decodes pixel data; it does not
decode ancillary metadata.

If `BRIDGE_API_KEY` is configured, send the same bearer as for chat. With no key,
this remains an unauthenticated loopback API and the image route accepts only a
`127.0.0.1` or `localhost` Host header. The route requires `application/json`,
not browser simple POST media types. These checks are not authentication: local
callers can spend Copilot quota if no key is set. Configure a key for shared use.

Each request uses its own temporary, non-continuing Copilot session and child
runtime, even when chat uses in-process hosting. It can approve just one call to
Copilot's native image tool. The bridge disables image-file saving, returns only
the validated bytes from the tool result, and never retries a generation. The
child gets only selected environment variables for startup and Copilot/GitHub
sign-in (including relevant path, proxy, and certificate settings); it never
receives `BRIDGE_API_KEY`. If using `gh` sign-in, `gh` must be on the bridge
process's `PATH` and signed in as the same user.

Only one image request may be active at a time (`429` when busy). Body upload
has a 15-second deadline. After the body is validated, `TURN_TIMEOUT_MS` (capped
at 10 minutes) covers workspace setup, SDK startup, sign-in check, session
creation, generation, and any cleanup still awaited before replying. If that
timer expires, the bridge returns `504` even if cleanup is still running. Response
flush has a separate 30-second deadline. A client disconnect, shutdown, or
request deadline requests cancellation; Copilot may already have charged quota.

Cleanup is complete only after the bridge stops the owned child and removes the
temporary session directory, if created. Chat uses a separate runtime and is
not restarted by image cleanup. If either cleanup step fails or is still pending
at the 11-second cleanup deadline, new image requests get `503`. Pending cleanup
that later succeeds restores image service once the original response has finished
or closed. `502` can indicate a signed-out runtime, a generation or cleanup
failure, or no valid image.

A terminal cleanup failure is not retried, and the image endpoint stays
unavailable until the bridge process exits. If child exit was confirmed and only
directory removal failed, the bridge can still shut down under `IDLE_EXIT_MS`
once idle. Pending cleanup or an unconfirmed child stop prevents idle shutdown.
A new process starts with a fresh image slot and no previous chat sessions; it
does not retry the failed request or remove leftover `copilot-bridge-image-*`
directories. If child exit was not confirmed, verify the old child has stopped
before restarting. Remove any leftover workspace from the system temp directory
only after confirming the associated child has exited.

**SDK logging limitation:** SDK 2.0.15 forwards runtime stderr directly to bridge
stderr, which may contain raw provider diagnostics. Its public spawned-stdio
options expose no stderr sink, and its log level does not filter this forwarding.
Treat bridge stderr as sensitive.

### Model catalog

Each entry is OpenAI-shaped (`id`, `object`, `owned_by`) plus: `name`,
`context_window`, `max_output_tokens`, `capabilities` (`streaming`, `tool_calls`,
`vision`, `structured_outputs`), `reasoning_efforts`, `default_reasoning_effort`,
`enabled` and `price_category`. The `auto` model also carries `fusion_tiers`
(Copilot Fusion): `[{id, name, description, enabled, default, promo}]`, with ids
such as `standard`, `high` and `max`. Enabled Fusion tiers are also exposed as
**separate selectable models**, for model pickers that only show model IDs:

| Model ID | Display name | Copilot routing |
| --- | --- | --- |
| `fusion` | Fusion | `auto` with `fusion_tier: standard` |
| `fusion-high` | Fusion High | `auto` with `fusion_tier: high` |

No extra request fields are needed: `{"model":"fusion-high","messages":[...]}`.
These entries inherit Auto's context budget and capabilities and include
`underlying_model: "auto"` and `fusion_tier`. Disabled tiers are not added as
model entries; additional enabled tiers use `fusion-<tier>` (e.g. `fusion-max`).
The catalog is cached for 5 minutes.

Fusion tiers that accept the 1M context size also get a `-900k` entry
(`FUSION_LONG_CONTEXT_TIERS`, default `standard`): `fusion-900k` (`context_tier:
long_context`, window `FUSION_LONG_CONTEXT_WINDOW`, default 900000); plain `fusion`
stays on the conservative window. Probed 2026-12-09: Fusion Standard took a 542k-token
prompt on the long tier; Fusion High ignores the tier and rejects prompts over 200k,
so it has no `-900k`. Plain `fusion` pins the default tier, but on 2026-12-09 Copilot
reported the same 922k session limit for both, so for Fusion the switch mainly changes the
window clients plan against.

Because Fusion routes per request, every Fusion tier without a size variant advertises the same
conservative window as `auto` (see [Context windows of `auto` and Fusion](#context-windows-of-auto-and-fusion)),
not the window of the model it may route to.

### Context size (100K / 1M)

Copilot lets you pick a context size for some models (the CLI's *Context Size*
toggle, e.g. Claude Haiku 5.5: 100K or 1M). The two sizes are Copilot's
`default` and `long_context` tiers, and the long one usually costs more per
token (see `billing.tokenPrices.longContext` in Copilot's catalog).

Hermes Agent has no context-size control of its own, but its model picker shows a
"Large context" switch on any model whose provider also lists `<model>-900k`. The
suffix is fixed by Hermes (whatever the real window), so a model with a size choice
is listed twice:

| Model ID | `context_length` | Copilot session |
| --- | --- | --- |
| `claude-haiku-5.5` | default tier (`100000`) | `contextTier: default` |
| `claude-haiku-5.5-900k` | long tier (`872000`) | `contextTier: long_context` |

Each entry advertises the prompt budget Copilot enforces for that tier, so clients
compact at the right point; the `-900k` entry carries `underlying_model` and
`context_tier`. The base entry lists its sizes in `context_tiers: [{id,
context_window, label, model}]`. Models with one size (and `auto`) get no `-900k`.

IDs from 1.1.x (`<model>-100k` / `-200k` / `-272k` / `-1m`, `fusion-200k`, `fusion-1m`) are
no longer listed but still accepted: `-1m` runs as `<model>-900k`, the others as the base ID.

With any OpenAI client you can also keep the base ID and send
`"context_tier": "default"` or `"long_context"`. A tier that conflicts with a
variant ID, or a tier on a model without the choice, returns `400`. Like
`reasoning_effort`, the tier is part of the session identity.

### Reasoning effort and Fusion

- `reasoning_effort`: one of the model's `reasoning_efforts` (e.g. `low`…`max`).
- `fusion_tier`: with `"model": "auto"`, one of `fusion_tiers[].id`. Alternatively,
  select `fusion` or `fusion-high` directly as the model (recommended for model
  pickers). An explicit tier conflicting with that model returns `400`.

Invalid values return `400` listing the allowed ones. Both are part of the
session identity, so changing them starts a new Copilot session. For clients
that fix one context window per chat, prefer `auto` or a specific model over
Fusion tiers (see [Context windows of `auto` and Fusion](#context-windows-of-auto-and-fusion)).

## Configuration

| Env var          | Default | Description                                   |
| ---------------- | ------- | --------------------------------------------- |
| `PORT`           | `8787`  | Listen port (`0` = random)                    |
| `DEFAULT_MODEL`  | `auto`  | Model used when a request omits `model`       |
| `BRIDGE_API_KEY` | unset   | If set, requires `Authorization: Bearer <key>` |
| `AUTO_CONTEXT_WINDOW` | `200000` | Window advertised for `auto` and Fusion tiers (smallest runtime budget seen; see [Context windows of `auto` and Fusion](#context-windows-of-auto-and-fusion)) |
| `FUSION_LONG_CONTEXT_TIERS` | `standard` | Comma-separated Fusion tier ids that get a `-900k` variant |
| `FUSION_LONG_CONTEXT_WINDOW` | `900000` | Window advertised for `fusion-900k` (Copilot reported a 922k session limit) |
| `STREAM_HEADER_DELAY_MS` | `8000` | Delay before SSE headers, so early errors return a real HTTP status |
| `IDLE_EXIT_MS`   | `0`     | Exit after this idle time (`0` = never); the Hermes plugin uses it so one bridge serves several Hermes processes |
| `SESSION_TTL_MS` | `3600000` | Idle time before a session is discarded     |
| `BUSY_WAIT_MS`   | `30000` | How long a follow-up waits for its session to finish a previous request |
| `TURN_TIMEOUT_MS`| `600000`| Max time for one Copilot turn                 |
| `EMIT_REASONING` | `1`     | Set `0` to hide model thinking (`reasoning_content`) |
| `SDK_COMPACTION` | `0`     | Set `1` to let Copilot compact sessions itself (see [Context compaction](#context-compaction)) |
| `COPILOT_BRIDGE_USAGE_FILE` | unset | Append request, error, session-break and compaction metadata as JSONL; unset disables usage logging |

The server binds to `127.0.0.1` only.

### Usage JSONL

When `COPILOT_BRIDGE_USAGE_FILE` is set, the bridge appends one JSON object per event with an ISO
UTC `ts`, `bridge_version` and `type`. It creates the parent directory as needed. If the file is
over 50 MiB at startup, it replaces `<file>.1` with the previous file. A file write failure is
logged once and never fails a request.

- `request`: requested `model`, `actual_model`, short `session` id, `session_key`, `reused`,
  `stream`, `finish_reason`, `tool_calls`, `duration_ms`, prompt/completion/cached token totals,
  `context_used`, `context_limit`, `ai_units`, `cost_multiplier`, `messages_sent`, and
  `content_filter`.
- `error`: `model`, HTTP `status`, `code`, truncated `message`, `duration_ms`, and `session_key`.
- `session_break`: short `reason`, `same_conversation`, `model`, and `session_key`.
- `compaction`: `kind` (`background` or `turn`), `model`, and `session_key`, when the bridge cancels
  or aborts Copilot compaction.

The file contains operational metadata only: it does not record prompts, completions, or tool
arguments/results.

## How session continuation works

OpenAI clients resend the full message list every turn. The bridge keeps live
Copilot sessions in memory and, per request:

1. Splits out `system`/`developer` messages (they become the session system prompt).
2. Looks for a session with the same model and system prompt whose recorded
   history is an exact prefix of the incoming messages.
3. **Match:** sends only the new messages to that session.
   **No match** (new chat, edited or forked history): creates a new session and
   replays the full transcript (including any tool calls/results) as its first
   prompt. The console prints why the previous session wasn't continued, e.g.
   `not continuing session 4811a6f2: history diverges at message #11`.
   If the matching session is still finishing a previous request, the bridge
   waits for it (up to `BUSY_WAIT_MS`) instead of forking.
4. After the reply, records `history + assistant reply` for the next turn.

A client can add a stable conversation id: `session_key` in the request body (or an
`x-session-key` header). Requests with a key only continue sessions with the same key, so look-alike
conversations (same system prompt and first messages) never share a Copilot session; when a keyed
conversation can't be continued (the client compacted, edited its history or rebuilt its system
prompt) the new session replaces the old one instead of keeping it until the TTL. The console says
why a session wasn't continued, with the first differing characters of a changed system prompt or the
tool call ids that differ. Requests without a key match on history alone, as before.
`GET /v1/sessions` lists live sessions, their keys and the bridge version (`bridge_version`).

Because the same session carries the whole conversation, Copilot's context and
prompt cache are reused rather than rebuilt from a replayed transcript.

### Response headers

| Header                     | Meaning                                         |
| -------------------------- | ----------------------------------------------- |
| `x-copilot-session-id`     | Copilot session serving the request             |
| `x-copilot-session-reused` | `true` if an existing session was continued     |
| `x-copilot-messages-sent`  | Number of messages actually forwarded to Copilot|

### Usage and cache reporting

`usage` contains `prompt_tokens`, `completion_tokens`, `total_tokens` and
`prompt_tokens_details.cached_tokens` (tokens served from the prompt cache). For
streams, set `stream_options: {"include_usage": true}` to get a final usage chunk.

`usage.prompt_tokens` is how full the context window is after the request
(Copilot's own window reading), not the billed sum. One request can make several
upstream calls (Fusion routing, internal steps); reporting their sum made clients
that size compaction from `prompt_tokens` (Hermes) compact far too early. Billed
totals stay in `x_copilot.request.tokens` and `usage.ai_units`.

## Context compaction

The client owns the conversation: it resends its whole transcript on every
request, so it is also the one that compacts it. The bridge therefore turns
Copilot's own compaction (the SDK's "infinite sessions") off. Otherwise Copilot
would summarize the session behind the client's back: `usage.prompt_tokens`
would drop while the client's transcript keeps growing, the client would compact
too late, and the next replay into a new session would overflow.

`infiniteSessions: { enabled: false }` alone does not stop the runtime from
compacting (probed with SDK 1.0.34), so the bridge also sets both compaction
thresholds to `1`. When a prompt no longer fits (the client compacted too late,
or Fusion routed the turn to a model with a smaller window), Copilot would still
compact before answering; the bridge stops that, drops the session and answers
the OpenAI way: HTTP 400, `code: "context_length_exceeded"`, "This model's
maximum context length is N tokens...". Clients such as Hermes then compact
their transcript and retry, which starts a fresh session. The console logs each
of these (`prompt exceeds the window ... the client compacts`).

Set `SDK_COMPACTION=1` for clients that never compact; Copilot then compacts
sessions itself (in the background from 80% of the window) and the bridge only
logs it.

## Context windows of `auto` and Fusion

Fusion tiers (`fusion`, `fusion-high`, `fusion-max`) and `auto` route **each
request** to a model of Copilot's choosing, and Copilot enforces that model's
context window **at runtime, per request**. Measured with Hermes Agent
(17.11.2026, bridge log):

| Model Copilot routed to | Runtime context window | Turns observed |
| ----------------------- | ---------------------- | -------------- |
| `claude-opus-5.5`       | 200,000                | 73             |
| `claude-sonnet-5.5`     | 200,000                | 10             |
| `gpt-6.1-sol`           | 272,000                | 32             |
| `gpt-6-luna`            | 272,000 (four turns were 200,000) | 28 |

There is no single correct window to advertise, so the bridge reports the
smallest observed budget, `AUTO_CONTEXT_WINDOW` (default `200000`), for `auto`
and every Fusion tier. A client that fixes one window per chat then compacts in
time for a Claude turn and never overflows; the cost is that a chat that would
have fit GPT's 272k window is compacted sooner than needed. Clients like that
should prefer `auto` (one conservative window) or a specific model (the catalog
window matches the model that answers) over Fusion tiers for long chats.

## Using it with agents

**Hermes Agent:** use the [`hermes-plugin-github-copilot`](https://github.com/paq85/hermes-plugin-github-copilot)
plugin (`hermes plugins install paq85/hermes-plugin-github-copilot --enable`). It
downloads and runs a pinned release of this bridge, so there is nothing to clone or start.

**Any other OpenAI-compatible client** (or Hermes' `custom` provider): start the
bridge and point the client at it:

```yaml
model:
  provider: custom
  base_url: http://127.0.0.1:8787/v1
  api_key: anything          # or your BRIDGE_API_KEY
  default: auto              # any id from GET /v1/models
```

What makes this work for agents:

- **Tool calling.** `tools` are registered as custom tools on the Copilot session
  (Copilot's own built-in shell/file tools are disabled). When the model calls
  one, the request returns `tool_calls` (`finish_reason: "tool_calls"`, streamed
  or not). The session waits; the next request with the `role: "tool"` results
  continues the **same** turn and session. Parallel tool calls are batched.
- **One session per conversation** with prompt-cache reuse (below).
- **Context size.** `/v1/models` reports `context_length` / `context_window`
  per model. To choose the context size in a client without a size control, pick a size variant such as
  `claude-haiku-5.5-900k` (see
  [Context size](#context-size-100k--1m)). `auto` and Fusion tiers get `AUTO_CONTEXT_WINDOW` (the smallest
  window Copilot enforces across the models they may route to; see
  [Context windows of `auto` and Fusion](#context-windows-of-auto-and-fusion)).
  If a client doesn't pick it up, set the context length in its config.
- If a client rewrites earlier history (e.g. context compression), a new session
  is started automatically.

## Thinking / reasoning

The model's thinking is returned separately from the answer, in the
DeepSeek-style `reasoning_content` field that Hermes Agent, Open WebUI,
opencode and the Vercel AI SDK display as a thinking block:

- streaming: `choices[0].delta.reasoning_content` chunks, before the answer's `delta.content`
- non-streaming: `choices[0].message.reasoning_content`

It is never mixed into `content`. Whether a model thinks depends on the model
and `reasoning_effort` (e.g. `claude-haiku-5.5` / `gpt-6-luna` with `high`).
Set `EMIT_REASONING=0` to hide it.

## Images (vision)

Send OpenAI-style content parts in user messages:

```json
{"role": "user", "content": [
  {"type": "text", "text": "What is in this picture?"},
  {"type": "image_url", "image_url": {"url": "data:image/png;base64,...."}}
]}
```

`image_url` may be a `data:` URL or an `http(s)` URL (fetched by the bridge,
max 20 MB, 30 s). Images are passed to Copilot as attachments, are part of
session matching (replayed history still continues the same session), and show
up as `images=N` in the logs. Models that report `capabilities.vision: false`
return `400`; unreachable or unsupported URLs also return `400`.

## Cost, context and session info

Every `/v1/models` entry with Copilot token prices also has an OpenRouter-style `pricing` object
(`prompt`, `completion`, `input_cache_read`, `input_cache_write`: US$ per token as strings, from
Copilot's AI units per million tokens at 1 AIU = US$0.01), so model pickers can show per-million
prices. The `-900k` entry carries the long tier's prices. `auto` and Fusion have none: they route
per request.

The response `usage` also carries `ai_units`: the AI units Copilot billed for that request
(1 AIU = US$0.01), so clients that price from `usage` can show the cost.

Every response carries an `x_copilot` object (also on the final streamed chunk):

```jsonc
{
  "session_id": "…", "session_reused": true, "messages_sent": 1,
  "model": "gpt-6-luna",                 // model actually used (relevant for auto)
  "duration_ms": 2300,
  "request": { "api_calls": 1, "tokens": {"prompt": 4312, "completion": 6, "cached": 1271},
               "cache_hit_ratio": 0.29, "ai_units": 0.0166, "cost_multiplier": 1 },
  "session": { "requests": 3, "tokens": {…}, "ai_units": 0.05, … },   // cumulative
  "context": { "used_tokens": 3043, "limit_tokens": 272000, "percent": 1.1,
               "system_tokens": …, "conversation_tokens": …, "tool_definition_tokens": …, "messages": … }
}
```

`ai_units` is Copilot's reported cost (nano-AIU ÷ 1e9); `cost_multiplier` is the
model's billing multiplier. Non-streaming responses also set the
`x-copilot-ai-units` and `x-copilot-context-used` headers.

| Method | Path                | Notes                                          |
| ------ | ------------------- | ---------------------------------------------- |
| GET    | `/v1/sessions`      | All live sessions with cumulative usage + context |
| GET    | `/v1/sessions/{id}` | One session                                    |

## Content filtering

When Copilot's content filter blocks a reply, the response has `finish_reason: "content_filter"`
(and `"content_filter": true` in `x_copilot`), the way OpenAI reports it. `content` holds
Copilot's explanation ("The model returned no content because the response was blocked by
content filtering."), not a model answer, so clients can show it as a refusal instead of storing
it or retrying it as an empty reply. The filter result is deterministic for the same
conversation: sending the same history again is usually blocked again (and billed again), so
change the conversation or use another provider instead. The bridge drops the Copilot session
after a blocked reply.

## Console logs

The server logs one line per request and one per response (colored on a TTY;
`NO_COLOR=1` disables):

```
22:37:28.410 → chat model=auto msgs=1 tools=0 session 0c9705c5 (new)
22:37:30.587 ← 200 0c9705c5 stop 2.3s model=gpt-6-luna in=4,312 (cached 1,271, 29%) out=6 cost=0.0166 AIU (x1) | ctx 3,043/272,000 (1%) | session: 1 req, 0.0166 AIU
```

It shows whether a session was continued or new, tools offered, tokens in/out,
cache hits, cost, context fill and running session totals.

## Tests

`npm run test:images` runs offline image endpoint fixtures without Copilot
credentials or quota. The live acceptance tests run against the real Copilot
runtime, acting as a history-resending
agent:

```bash
npm test             # MODEL=<id> to override the model
```

They verify that: a multi-turn chat (including a streamed turn) stays in one
session and forwards only new messages; diverging history starts a new session;
concurrent conversations stay isolated; and continued turns report
`cached_tokens > 0`.

## Limitations

- Sampling parameters (`temperature` etc.) and `tool_choice` are ignored.
- Fusion tiers route per request, so they share one advertised window (`auto`'s);
  clients that fix one window per chat cannot track the per-model limits - see
  [Context windows of `auto` and Fusion](#context-windows-of-auto-and-fusion).
- Images in tool-result messages are not forwarded.
- Sessions live in memory and are lost on restart.
- Chat Copilot sessions auto-approve their own tool permissions; image sessions do not.
- Intended for local, single-user use.

## Files

- `server.mjs` — the bridge (single file, no build step)
- `acceptance.test.mjs`, `multi-session.test.mjs` — live tests
- `images.test.mjs` — offline image endpoint tests
- `run.cmd`, `run.ps1` — launchers
- `AGENTS.md` — guidance for coding agents, including the versioning and release rules
