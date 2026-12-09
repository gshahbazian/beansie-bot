# `beansie-bot` - Local HTTP API, `#alerts` & OTLP Telemetry (Part 4 Blueprint)

> Verified directly against `effect@4.2.1` (`effect/http`, `effect/http-api`, `effect/observability`), `@effect/platform-node@4.2.1`, landed Part 1-3 code on `main` (`120cbbe`), and the observability plan ([005-observability.md](./005-observability.md), step 2).

---

## 1. Real `/health` & Local Sessions HTTP API (`packages/server/src/http.ts` & `http-sse.ts`)

The local HTTP server binds to loopback only (`127.0.0.1`, `::1`, or `localhost`, default `127.0.0.1:4242`) and talks exclusively to `GatewayDb`, `PiDurableService`, `BackendRouter`, and `DiscordService`. Because the control routes are unauthenticated and expose prompt submission and tool execution:

- Reject non-loopback `host` values at startup with `ConfigError` unless an explicit remote-exposure gate is added in a later phase.
- Enforce a request guard middleware on all control routes: validate the `Host` header against loopback hosts (`127.0.0.1`, `[::1]`, `localhost` with optional port) and reject requests carrying any `Origin` header or `Sec-Fetch-Site: cross-site` with `403`, blocking DNS rebinding and browser-initiated cross-site requests.

### `GET /health`

Replaces the Part 1 stub with live readiness checks:

- **Checks:**
  - `uptimeSeconds`: monotonic process uptime since server boot.
  - `database` & `unfinishedTurns`: run `GatewayDb.ping()` (`SELECT 1`) and `GatewayDb.listUnfinishedTurns()` (or `countUnfinishedTurns()`). If **either** query fails, mark `database: "error"` and `unfinishedTurns: null` so no DB error escapes the structured health response.
  - `discord`: reads `DiscordService.getHealth()` (`{ status: "disabled" | "connecting" | "ready" | "disconnected", guildId?, botUserId?, pingMs? }`).
- **Status codes:**
  - **`200 OK`** (`status: "ok"`): `database === "ok"` AND `discord.status` is `"ready"` or `"disabled"`.
  - **`503 Service Unavailable`** (`status: "degraded"`, encoded via `HttpApiSchema.status(503)`): `database === "error"` OR Discord is configured (`discord.status !== "disabled"`) and not `"ready"`.
- Both `200` and `503` return the same structured JSON shape so `curl` and scripts see which dependency degraded.

### Sessions & Fork Endpoints (`SessionsGroup` on `BeansieApi`)

All JSON endpoints live in `effect/http-api` (`BeansieApi` -> `SystemGroup` + `SessionsGroup`) with typed `effect/schema` payloads and error status mappings (`400` invalid model/input, `404` unknown session/entry, `409` aborted turn, `502` failed turn):

| Method & Path                     | Request / Query                                     | Response                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`GET /sessions`**               | none                                                | Enumerates all durable conversations via `PiDurableService.listSessions()` (paging `harness.scanConversations({}, ...)`) and left-joins optional Discord bindings from `GatewayDb.listChannelSessions()` by `sessionId`. Works even when Discord is disabled and includes API-created/forked sessions.                                                                                                                                                                                                                                |
| **`POST /sessions`**              | `{ modelId?, cwd?, thinkingLevel?, instructions? }` | Maps `modelId` explicitly to `PiDurableService.createSession({ sessionModelOverride: modelId, cwd, thinkingLevel, instructions })`, reads persisted metadata via `getSession(sessionId)`, and returns `201` with `{ sessionId, modelId, cwd, thinkingLevel }`.                                                                                                                                                                                                                                                                        |
| **`GET /sessions/:id`**           | path `:id`                                          | Reads `PiDurableService.getSession(id)` (plus optional `discordChannelId` if bound in `channel_sessions`). Returns `404` if absent; otherwise `{ sessionId, parentSessionId, forkEntryId, modelId, thinkingLevel, cwd, busy, discordChannelId, messages }`.                                                                                                                                                                                                                                                                           |
| **`PATCH /sessions/:id/model`**   | `{ modelId, thinkingLevel? }`                       | Explicit session-wide model update: if `id` is bound in `channel_sessions`, acquire that channel's semaphore, recheck that the channel is still bound to `id`, and hold the permit across both `PiDurableService.setModel(id, modelId, thinkingLevel)` and (if still bound to `id`) `GatewayDb.setModelOverride(channelId, canonicalModelId)` so `/new` races cannot target a replacement session and the next Discord turn never restores the previous override. Returns `200` with updated `{ sessionId, modelId, thinkingLevel }`. |
| **`POST /sessions/:id/messages`** | `{ text, requestId? }`                              | Validates non-empty trimmed `text`, namespaces caller-supplied `requestId` as `http:${requestId}` (keeping HTTP request IDs disjoint from Discord snowflakes), admits via `PiDurableService.startTurn(id, text, { requestId })`, drains to `Completed`, and returns `{ sessionId, userEntryId, assistantEntryId, text }`.                                                                                                                                                                                                             |
| **`POST /sessions/:id/fork`**     | `{ entryId, modelId?, cwd?, thinkingLevel? }`       | Calls `PiDurableService.forkSession(id, entryId, { modelId, cwd, thinkingLevel })`, reads persisted metadata via `getSession`, and returns `201` with `{ sessionId, parentSessionId: id, forkEntryId: entryId, modelId, cwd }`.                                                                                                                                                                                                                                                                                                       |
| **`POST /sessions/:id/stop`**     | path `:id`                                          | Calls `PiDurableService.abortTurn(id)` and returns `200 { ok: true }` (or `404` if absent).                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### `GET /sessions/:id/events` (Server-Sent Events in `http-sse.ts`)

Mounted alongside `BeansieApiLayer` using `HttpRouter.add` + `HttpServerResponse.stream` (`Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`):

- Add a read-only `PiDurableService.observeSession(sessionId)` method that attaches `conversation.watch(context)` once (failing with `session_not_found` -> `404` if absent) and derives **both** the initial `snapshot` and all subsequent `delta` cursors from that same watch attachment so no commit can fall between snapshot and stream.
- Because `conversation.watch()` folds rapid commits and retains a bounded entry window (50-100 entries), track `lastEmittedEntryId` in `observeSession`: whenever a watch revision's window omits committed entries after `lastEmittedEntryId` (`view.before !== undefined && view.before > lastEmittedEntryId`), backfill the missing range in ascending order via `conversation.entries({ minEntryId: lastEmittedEntryId, maxEntryId: view.before, order: "ascending" }, ...)` (paging until exhausted and emitting only entries strictly `> lastEmittedEntryId`) before emitting the revision's entries and live delta.
- Encode SSE frames (`event: <name>\ndata: <json>\n\n`) to `Uint8Array` via `TextEncoder` for `HttpServerResponse.stream`:
  1. `event: hello` - `{ sessionId, connectedAt }`
  2. `event: snapshot` - `{ sessionId, modelId, cwd, busy, messageCount, lastEntryId }` (from the watch's initial `ConversationView`)
  3. `event: delta` - incremental committed entries, live partial text/tool status updates, and busy/idle transitions
  4. `: keepalive\n\n` comment every 15 seconds (`Schedule.spaced("15 seconds")`)
- Disconnecting the HTTP client interrupts the stream fiber and detaches the `pi-durable` watch cleanly via Effect's `Scope`.

---

## 2. `#alerts` Connection Notices & Downtime Tracking (`packages/server/src/alerts.ts`)

### Config Addition (`config.ts` & `config.example.yaml`)

- Add optional `discord.alertsChannelId: Schema.optional(DiscordId)` with env override `DISCORD_ALERTS_CHANNEL_ID`.
- When `alertsChannelId` is unset (or Discord is disabled), alerts are logged only and never fail startup.

### `AlertsService` (`Layer.effect`)

1. **Downtime watermark (`<dataDir>/last-connected`):**
   - Gate the **shared** `<dataDir>/last-connected` writer behind a `Latch` that opens only **after** the startup snapshot finishes reading the previous `<dataDir>/last-connected` value, and serialize all writes (both periodic 60-second writes and reconnect writes) through one `Semaphore(1)` writer (`writeFile` to `<dataDir>/last-connected.tmp` then `rename`) so neither path can overwrite the previous watermark early or collide on the temp file.
2. **Startup notice (captured before recovery, failure-isolated):**
   - Inside `DiscordService`'s `ClientReady` path - **before** starting unfinished-turn recovery and **before** opening the watermark writer latch - capture the startup snapshot `{ previousConnectedAt, unfinishedTurns }`.
   - Wrap both the watermark read and the unfinished-turn query in `Effect.catch` -> `Effect.logWarning` (falling back to `null` fields) so a read failure can **never** prevent recovery from starting or opening its `Latch`.
   - Deliver the startup notice asynchronously on a separate best-effort fiber so posting to `#alerts` never delays turn recovery:
     - With prior timestamp: `"🟢 beansie-bot started (down <duration>, recovering <N> unfinished turns)."`
     - First boot: `"🟢 beansie-bot started (first boot)."`
3. **Reconnect notice (`ShardReconnecting` -> `ShardReady` / `ShardResume`):**
   - In `discord.js@14.28.1`, recoverable gateway drops emit `Events.ShardReconnecting` (while `ShardDisconnect` fires only on unrecoverable closes).
   - Record the first `ShardReconnecting` timestamp for the configured guild's shard (preserving the earliest timestamp across repeated reconnect attempts). When that shard emits `Events.ShardReady` or `Events.ShardResume`, compute outage duration and clear the timestamp.
   - Post `"🔄 Discord reconnected (was down <duration>)."` to `alertsChannelId` only when the drop lasted **>= 60 seconds** (ignoring brief Discord-initiated reconnects).
4. **Isolation:**
   - Every `#alerts` send is best-effort (`Effect.catch` -> `Effect.logWarning`), so an invalid channel ID or missing permission never crashes the server or interrupts turns.

---

## 3. Optional OTLP Export, Spans & Header Secret Hygiene (`telemetry.ts` & `host-env.ts`)

### `TelemetryLayer` (`packages/server/src/telemetry.ts`)

Uses Effect 4.2's built-in `effect/observability` with zero new packages:

```ts
import { NodeHttpClient } from "@effect/platform-node";
import { Layer } from "effect";
import { Otlp, OtlpSerialization } from "effect/observability";

export const TelemetryLayer = Otlp.layerFromConfig({
  resource: { serviceName: "beansie-bot" },
  loggerMergeWithExisting: true,
}).pipe(Layer.provide(OtlpSerialization.layerJson), Layer.provide(NodeHttpClient.layerUndici));
```

Verified `effect@4.2.1` behavior & layer ordering:

- **Off by default:** `Otlp.layerFromConfig` exports nothing unless `OTEL_EXPORTER_OTLP_ENDPOINT` (or a per-signal endpoint) AND its signal exporter (`OTEL_TRACES_EXPORTER=otlp`, optionally `OTEL_LOGS_EXPORTER=otlp` / `OTEL_METRICS_EXPORTER=otlp`) are set.
- **Layer ordering (`LogFilesLive` -> `TelemetryLayer`):** `loggerMergeWithExisting: true` reads the active loggers present when `TelemetryLayer` is constructed. Provide `LogFilesLive` to `TelemetryLayer` first (`TelemetryLayer.pipe(Layer.provideMerge(LogFilesLive))`) and provide the resulting combined observability layer to HTTP, Discord, and Alerts so both daily JSONL log files and OTLP logs stay active.
- **Vendor-neutral & non-blocking:** Sends standard OTLP/HTTP JSON (supporting `OTEL_EXPORTER_OTLP_HEADERS` for hosted provider API keys). Export runs asynchronously with bounded queues and `E = never`, so an unreachable collector never blocks or fails a turn.

### Spans & Privacy

- Wrap each Discord turn in a root span (`DiscordRouter.handleTurn`) annotated with `discord.message_id`, `discord.channel_id`, `beansie.session_id`, `beansie.model`, and `beansie.outcome`.
- Add child spans around `DiscordTransport.sendMessage` / `editMessage`, `PiDurableService.startTurn`, and `CliProvider.run` recording IDs, model, tool names, token counts (when returned), duration, and outcome.
- **Privacy invariant for exported spans & logs:** Effect's OTLP tracer automatically serializes failed span causes into OTel status messages and exception events (including raw error text and stack traces), and OTLP log export ships structured log fields. At every traced and logged boundary - including `HarnessOptions.onReport` (`pi-durable.ts`) and `finishUnanswered` (`discord/streamer.ts`) - never let raw provider error strings or causes escape into exported spans or logs; export only safe error categories and outcomes (`PiDurableError.reason`, `BackendError._tag`, `DiscordError.reason`, `beansie.outcome`).

### OTLP Header Secret Hygiene (`packages/server/src/runtime/host-env.ts` & `cli-providers/shared.ts`)

`NodeExecutionEnv` has no constructor `inheritEnv` option, and its `shellEnv` overlays `process.env`; at execution time, `exec(..., { inheritEnv: false, env })` uses only `options.env` and ignores `shellEnv`.

- Add a `sanitizedChildEnv()` helper in `host-env.ts` that returns a copy of `process.env` with these four keys removed:
  - `OTEL_EXPORTER_OTLP_HEADERS`
  - `OTEL_EXPORTER_OTLP_TRACES_HEADERS`
  - `OTEL_EXPORTER_OTLP_LOGS_HEADERS`
  - `OTEL_EXPORTER_OTLP_METRICS_HEADERS`
- Wrap `NodeExecutionEnv.exec` in `host-env.ts` so every execution preserves an explicit caller opt-out (`const baseEnv = options?.inheritEnv === false ? {} : process.env`), strips those four keys from the **final merged** environment (`stripOtlpHeaders({ ...baseEnv, ...options?.env })`), and passes `inheritEnv: false`, ensuring ambient variables are never restored when a caller opted out and explicit `options.env` overrides cannot re-introduce the four headers.
- Pass `env: sanitizedChildEnv()` and `extendEnv: false` to `ChildProcess.make` in `packages/server/src/runtime/cli-providers/shared.ts` so `bash` and local CLIs never read an OTel provider API key from the environment.

---

## 4. Server Composition (`packages/server/src/index.ts`)

Extend the existing `MainLive` graph in `packages/server/src/index.ts`:

- Build `ObservabilityLive = TelemetryLayer.pipe(Layer.provideMerge(LogFilesLive))` on top of `AppConfig.layer` and `NodeServices.layer`.
- Keep `StorageLive`, `RuntimeLive`, and `DiscordLive`, and add `AlertsService.layer`.
- Provide `StorageLive`, `RuntimeLive`, and `DiscordLive` into `HttpLive` serving `Layer.mergeAll(BeansieApiLayer, SessionsSseRouteLayer)`, and provide `ObservabilityLive` to all downstream layers.

---

## 5. Module Layout & Golden Tests for Part 4

```text
packages/server/src/
├── http.ts                # Real GET /health (200/503) + SessionsGroup endpoints
├── http-sse.ts            # GET /sessions/:id/events SSE stream + 15s keepalive
├── alerts.ts              # AlertsService (<dataDir>/last-connected, startup & >=60s reconnect notices)
├── telemetry.ts           # TelemetryLayer (Otlp.layerFromConfig + OtlpSerialization.layerJson + NodeHttpClient)
└── index.ts               # Full Phase 1 MainLive layer composition + loopback host guard
```

Part 4 also touches `config.ts` / `config.example.yaml` (`discord.alertsChannelId`, loopback check), `storage/gateway-db.ts` (`ping`), `runtime/pi-durable.ts` (`listSessions`, `observeSession`), `runtime/host-env.ts` & `runtime/cli-providers/shared.ts` (`sanitizedChildEnv`, `inheritEnv: false`, `extendEnv: false`), and `discord/client.ts` (pre-recovery startup alert snapshot and `ShardReconnecting` / `ShardReady` / `ShardResume` events).

### Golden Tests for Part 4 (per `beansie-tests`)

1. **`http.test.ts` - `/health`, Sessions CRUD/Fork & SSE:**
   - `GET /health` returns `200` when DB is healthy and Discord is `disabled` or `ready`, and `503` when either DB ping or unfinished-turns query fails, or when Discord is configured-but-`disconnected`.
   - `POST /sessions` (with explicit `modelId` -> `sessionModelOverride`) -> `POST /sessions/:id/messages` (with `http:` namespaced `requestId`) -> `PATCH /sessions/:id/model` (verifying bound `channel_sessions.model_override` stays in sync) -> `GET /sessions/:id` -> `POST /sessions/:id/fork` -> `GET /sessions` (verifying API-created sessions appear even with Discord disabled) -> `POST /sessions/:id/stop`, plus `404` on unknown session/entry, `ConfigError` on non-loopback `HOST`, and `403` on non-loopback `Host` or browser `Origin` headers.
   - `GET /sessions/:id/events` streams `hello`, `snapshot`, and live `delta` frames from a single watch attachment during an active turn and detaches cleanly on client disconnect.
2. **`alerts.test.ts` - Downtime watermark & `#alerts` thresholds:**
   - Captures previous `<dataDir>/last-connected` and unfinished-turn count before recovery, posts startup notice without blocking recovery, posts reconnect notice when `ShardReconnecting` -> `ShardReady`/`ShardResume` >= 60s, suppresses reconnect notice when < 60s, and behaves as a clean no-op when `alertsChannelId` is unset.
3. **`telemetry.test.ts` - OTLP export, privacy & header secret stripping:**
   - `TelemetryLayer` composed over `LogFilesLive` preserves daily JSONL file logging, exports valid OTLP JSON trace/log payloads to a local mock HTTP server when `OTEL_EXPORTER_OTLP_ENDPOINT` + `OTEL_TRACES_EXPORTER=otlp` (+ `OTEL_LOGS_EXPORTER=otlp`) are set, verifies a sentinel provider error string is absent from **both** exported spans and exported logs (including `onReport` and `finishUnanswered`), and never fails a turn when the collector is unreachable.
   - Sentinel `OTEL_EXPORTER_OTLP_HEADERS` (and per-signal `*_HEADERS`) are stripped from both `HostEnvironment.executionEnv().exec(...)` (`inheritEnv: false`) and `ChildProcess.make` (`extendEnv: false`) child environments.
