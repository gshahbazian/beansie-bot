# `beansie-bot` - Local MCP Bridge for CLI Providers (Phase 5 Blueprint)

> Companion to [003-pi-durable-and-cli-providers.md](./003-pi-durable-and-cli-providers.md), [009-t3-and-schedules.md](./009-t3-and-schedules.md), and [010-browse-and-launchd.md](./010-browse-and-launchd.md).  
> **Prerequisite:** Phase 4A from [010-browse-and-launchd.md](./010-browse-and-launchd.md) (`BrowseService`, binary `OutboundFile`, and `TurnEvent.ToolResult.images`) lands before the `browse_*` tools and inline screenshot delivery in this doc.  
> Verified against `@modelcontextprotocol/sdk@1.32.2` (`Server`, `WebStandardStreamableHTTPServerTransport`), `effect@4.2.1`, installed `claude 2.1.341` (`--mcp-config` with `${BEANSIE_MCP_TOKEN}` header expansion), `codex 0.175.0` (`-c mcp_servers.beansie={url=...,bearer_token_env_var=...,tool_timeout_sec=310}`), and landed code on `main` (`e553866`).  
> **`cli-agy` scope note:** Live testing against installed `agy 1.5.26` showed `--settings` rejects `mcpServers` and no per-session `--mcp-config` flag exists. `cli-agy` MCP injection is deferred until `agy` adds a per-session MCP flag (it continues running with its own tools and user MCP config).

---

## 1. Goal

Give **both** native `pi-ai` providers and CLI providers (`cli-claude`, `cli-codex`) the exact same `beansie-bot` harness tools and inline Discord screenshot uploads, with zero duplicated business logic:

- **Native `pi-ai` providers** continue calling the `pi-durable` extensions (`memoryExtension`, `t3Extension`, `schedulerExtension`, `browseExtension`).
- **CLI providers (`cli-claude`, `cli-codex`)** connect to a loopback-only **Streamable HTTP MCP endpoint** (`http://<host>:<port>/mcp`) hosted inside `beansie-bot`'s existing HTTP server, injected per turn via CLI flags + child env vars so global user MCP configs stay untouched and existing user MCPs keep working alongside `beansie`.

---

## 2. Local MCP Server (`packages/server/src/mcp/`)

### `BeansieMcpService` (`packages/server/src/mcp/service.ts`)

Sits in `RuntimeLive` below `PiDurableService` (depending on `MemoryStore`, `GatewayDb`, `T3CodeService`, `SchedulerService`, and `BrowseService` - strictly acyclic; `BackendRouter` does **not** depend on `BeansieMcpService`, avoiding a cycle through `SchedulerService -> BackendRouter`):

- **Bound endpoint readiness (`Deferred<string>`):**
  - Holds a `Deferred<string>` (`endpoint`) resolved by a post-serve `Layer.effectDiscard` piped **after** `HttpRouter.serve(...)` (mirroring `HttpServer.withLogAddress`, using `HttpServer.formatAddress(server.address) + "/mcp"` to handle IPv6 `[::1]` brackets and `port: 0` ephemeral ports), guaranteeing `/mcp` is actively serving before any recovered CLI turn runs.
  - `registerTurn` awaits `endpoint` (with a `15 seconds` timeout so a failed HTTP bind errors cleanly instead of hanging).
  - Expose `BeansieMcpService.layerDisabled` for unit tests without an HTTP server (`registerTurn` returns `undefined` immediately without awaiting `endpoint`; never treat `config.port === 0` as disabled).
- **Per-turn token registry (`registerTurn`):**
  - Yielded inside `cliExtension` (`runtime/cli-extension.ts`, built inside `PiDurableService` strictly above `BeansieMcpService`). `cliExtension.authorizeTurn` attaches a scoped `registerMcpTurn` acquisition callback onto `CliTurnGrant` (not onto the schema'd `CliRequest` payload).
  - `runCli` (`runtime/cli-providers/shared.ts`) acquires `registerMcpTurn` inside its own `Effect.scoped` **only** when `request.toolsEnabled` is `true` (avoiding token leaks on early `signal?.throwIfAborted()` and never injecting MCP on `toolsEnabled: false` turns).
  - `registerTurn` mints a random 32-byte hex `turnToken` (`randomBytes(32).toString("hex")`), creates a per-turn `AbortController`, and stores `ActiveCliTurn` (`{ conversationId, submissionIds, abortController, sawUnsafeToolCall: false }`) in a `Map<string, ActiveCliTurn>`.
  - On scope exit (CLI exit or `/stop`), the finalizer removes the token from the `Map` and calls `abortController.abort()` so any in-flight MCP tool call cancels immediately.
- **Authentication:**
  - Every `/mcp` request (`POST`, `GET`, `DELETE`) must present an active `Authorization: Bearer <turnToken>` matching the in-memory `Map` (returning `401 Unauthorized` otherwise). Never log the `Authorization` header or `turnToken`.
- **Mutating-tool retry guard:**
  - Before executing any `replay: "unsafe"` tool (`note_short_term`, `t3_start`, `t3_send`, `t3_stop`, `schedule_job`, `browse_call`), mark `sawUnsafeToolCall = true` on the active turn handle (surfaced via a callback / boolean on the `registerMcpTurn` handle owned by `start()`, not looked up from the `Map` after `runCli`'s scope closes). `shared.ts` checks this flag in `writer.end()` alongside `MessageWriter.#sawToolUse` so a non-zero CLI exit after an unsafe MCP mutation never retries and duplicates the side effect. (Across a full host restart, CLI turns retain their existing best-effort recovery semantics.)
- **Shared tool catalog (10 harness tools; CLIs keep their own native coding tools):**
  - Extract a lightweight `run(args, { conversationId, signal })` function + reuse the existing plain JSON Schema `parameters` objects and `packages/server/prompts/tools/*.md` descriptions so `pi-durable` extensions and `BeansieMcpService` execute identical logic:
    - Memory: `note_short_term`, `search_history`
    - T3 Code: `t3_projects`, `t3_start`, `t3_send`, `t3_show`, `t3_stop`
    - Schedules: `schedule_job` (uses `GatewayDb.findChannelBySession(String(activeTurn.conversationId))` and `owningChannelId`, enforcing the exact same `GuildText` normalization and `PrivateThread` guard as `schedulerExtension`)
    - Browse: `browse_tools`, `browse_call` (saves full-res screenshots to `<dataDir>/artifacts/`, resizes via `fitInputImage`, returns `{ type: "image", data, mimeType }` using the fitted `data`/`mimeType` + artifact path, and stores the fitted bytes under `activeTurn.submissionIds` for inline Discord upload)

### Stateless HTTP Route (`packages/server/src/http-mcp.ts`)

Mounted in `HttpLive` (`index.ts`) alongside `BeansieApiLayer` and `SessionsSseRouteLayer` (automatically protected by `LoopbackGuardLayer`, which rejects non-loopback `Host` and any `Origin` header with `403`):

- Authenticates every request first (`401` if invalid/missing bearer token).
- Explicitly returns `405 Method Not Allowed` with `Allow: POST` for `GET /mcp` and `DELETE /mcp` **before** calling the SDK transport (since `WebStandardStreamableHTTPServerTransport` opens an SSE stream on `GET` and returns `200` on `DELETE` even in stateless mode).
- For each authenticated `POST /mcp`, inside `Effect.scoped`:
  - Creates `new Server(CLIENT_INFO, { capabilities: { tools: {} } })` and `new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })`, acquiring both with `Effect.acquireRelease(..., () => Effect.promise(() => server.close()))` so HTTP disconnects / fiber interruptions call `server.close()` and abort `extra.signal`.
  - Passes `AbortSignal.any([extra.signal, requestController.signal, activeTurn.abortController.signal])` into each tool handler, registering `requestController` in `activeTurn.inFlight` keyed by JSON-RPC `requestId` for the duration of the call. If a separate `POST /mcp` delivers `notifications/cancelled` for that `requestId`, look up and abort `activeTurn.inFlight.get(requestId)` so HTTP disconnects, MCP `notifications/cancelled`, and Discord `/stop` all cancel blocked `browse_call` or `t3_*` calls immediately.
  - Bridges `HttpServerRequest.toWeb` -> `transport.handleRequest(webRequest)` -> `HttpServerResponse.fromWeb(webResponse)`.
- Configure `createServer({ requestTimeout: 0 })` in `index.ts` so Node's default 300s `requestTimeout` does not race a 300s `browse_call`.

---

## 3. CLI Provider Injection & Ordered Screenshot Parity

### Per-Turn CLI Flags (`runtime/cli-providers/`)

- Update `CliAdapter.invocation` (`shared.ts`) to receive `AuthorizedCliRequest` plus the acquired `{ url, env }` handle (leaving `CliRequest` untouched) and return `{ args, stdin, env? }`.
- In `runCli` (`shared.ts`), pass `env: extraEnv, extendEnv: true` to `ChildProcess.make` (required because `extendEnv` defaults to `false` in Effect 4.2.1!) using `Redacted.make(token)` for `BEANSIE_MCP_TOKEN`, and scrub the active `turnToken` from CLI stderr/errors before logging or posting to Discord.
- **`cli-claude` (`claude.ts`):** When `toolsEnabled && mcp`, pass (before `--dangerously-skip-permissions`, since `--mcp-config` is variadic):
  ```text
  --mcp-config {"mcpServers":{"beansie":{"type":"http","url":"<url>","headers":{"Authorization":"Bearer ${BEANSIE_MCP_TOKEN}"}}}}
  ```
  with `env: { BEANSIE_MCP_TOKEN: Redacted.make(token), MCP_TOOL_TIMEOUT: "310000" }` (keeping the token out of `argv`, keeping user Claude MCPs enabled without `--strict-mcp-config`, and allowing 300s Browse handoffs).
- **`cli-codex` (`codex.ts`):** When `toolsEnabled && mcp`, pass:
  ```text
  -c mcp_servers.beansie={url="<url>",bearer_token_env_var="BEANSIE_MCP_TOKEN",tool_timeout_sec=310}
  ```
  with `env: { BEANSIE_MCP_TOKEN: Redacted.make(token) }`.
- **`cli-agy` (`agy.ts`):** Unchanged (deferred until `agy` adds per-session MCP injection).

### Ordered Inline Browse Screenshots for CLI Turns

- `BeansieMcpService` buffers fitted `browse_call` images keyed by `submissionId` (enforcing the cumulative **4-image / 8 MiB** cap **per submission** across any retried CLI attempts, with a short TTL cleanup for abandoned entries).
- In `PiDurableService.startTurn` (and `settledEvents` for fast in-process `wasSettledBefore` turns), drain buffered CLI images for **all** `submissionIds` in the turn (in order) and emit a `TurnEvent.ToolResult({ callId, name: "browse_call", isError: false, images })` synchronously on the `views` stream **immediately before** emitting `TurnEvent.Completed` (eliminating any `Stream.merge` race with `CliStatusBus`).
- `discord/streamer.ts` handles those images identically to native `pi-ai` turns (appending alongside `response.md` within the 8 MiB budget with text-only fallback on upload failure). Across-restart crash recovery of CLI-turn screenshots is best-effort (the saved `<dataDir>/artifacts/` path in the tool's text output is the durable fallback).

---

## 4. Module Layout & Golden Tests

```text
packages/server/src/
├── http-mcp.ts                # McpRouteLayer (stateless Streamable HTTP /mcp, Bearer auth, explicit 405)
└── mcp/
    ├── service.ts             # BeansieMcpService (Deferred endpoint, per-turn registry, shared tool dispatch)
    └── mcp.test.ts            # End-to-end MCP client, auth, cancellation, channel scoping, and CLI parity tests
```

Also touches `runtime/cli-extension.ts` (acyclic `registerMcpTurn` on `CliTurnGrant`), `runtime/cli-providers/{shared,claude,codex}.ts` (`AuthorizedCliRequest` invocation, `extendEnv: true`, `Redacted` `BEANSIE_MCP_TOKEN`, token scrubbing, `sawUnsafeToolCall` retry guard), `runtime/pi-durable.ts` (draining per-submission CLI images synchronously before `Completed`), `memory/extension.ts`, `t3/extension.ts`, `watchers/scheduler-extension.ts`, `browse/extension.ts` (shared `run()` handlers), and `index.ts` (wire `BeansieMcpService.layer` into `RuntimeLive`, `McpRouteLayer` into `HttpLive`, `requestTimeout: 0`).

### Golden Tests (`mcp/mcp.test.ts`)

1. **Auth, origin guard & stateless Streamable HTTP:** Connects a real `@modelcontextprotocol/sdk` `Client` + `StreamableHTTPClientTransport` to `/mcp` on an ephemeral `port: 0` server, verifying `401` without/with an invalid or unregistered `turnToken`, `403` when an `Origin` header is sent, `405` (`Allow: POST`) on `GET` and `DELETE`, `initialize` -> `tools/list` returning all 10 tools, and clean teardown after unregister.
2. **Cancellation & unsafe retry guard:** Cancels an in-flight blocked `browse_call` via turn unregister (`/stop`), MCP `notifications/cancelled` (correlated by `requestId`), and HTTP disconnect, verifying the underlying handler's `AbortSignal` fires immediately; verifies `sawUnsafeToolCall` blocks CLI retries when a CLI exits non-zero after a mutating MCP call before stdout `ToolUse`.
3. **Channel-scoped `schedule_job`, `note_short_term` & `t3_*`:** Verifies a CLI turn bound to a public thread resolves to the owning `GuildText` channel, rejects private threads, and shares identical behavior with the native extensions.
4. **Browse screenshot parity for CLI turns:** Calls `browse_call` over `/mcp` during a mock CLI turn, verifying fitted MIME type / artifact persistence, per-submission 4-image / 8 MiB caps, ordered delivery before `Completed` (no `CliStatusBus` race), and inline binary attachment via `DiscordTransport`.
5. **CLI invocation flags & env:** Verifies `claude` and `codex` adapters emit the expected flags with `BEANSIE_MCP_TOKEN` in `extraEnv` (`extendEnv: true`, never in `argv`) when `toolsEnabled: true`, omit them when `toolsEnabled: false`, and scrub the token from stderr/error messages.
