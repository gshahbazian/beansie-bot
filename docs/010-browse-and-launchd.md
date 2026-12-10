# `beansie-bot` - OpenCode Browse, Heartbeat & `launchd` (Phase 4 Blueprint)

> Companion to [001-project-spec.md](./001-project-spec.md) and [005-observability.md](./005-observability.md).  
> Verified against `@modelcontextprotocol/sdk@1.32.2` (`Client`, `StdioClientTransport`), `@earendil-works/pi-durable@1.8.0` (`createCodingTools`, `ToolExecutionResult`, `ToolResultEntry`), `effect@4.2.1`, `discord.js@14.28.1`, and landed server code on `main`.  
> Direct `bash`, `read`, `write`, and `edit` tools are already installed via `createCodingTools()` (`runtime/pi-durable.ts`), so Phase 4 focuses on **Phase 4A (OpenCode Browse MCP + inline screenshots)**, **Phase 4B (external uptime heartbeat)**, and **Phase 4C (macOS `launchd` LaunchAgent)**.

---

## 1. Phase 4A - OpenCode Browse MCP (`packages/server/src/browse/`)

`beansie-bot` connects to **OpenCode Browse** (`anomalyco/browse`) over MCP `stdio` (`browse mcp`) so the agent can drive your real logged-in browser profile (cookies, sessions, and extensions) without blocking server startup or bloating non-browser prompts. Human handoffs (logins/2FA) use Browse's native browser card while the tool call waits within its configured timeout (no extra Discord handoff notification protocol).

### Config (`config.ts` & `config.example.yaml`)

Add an optional `browse` section to `AppConfig` (following the existing `Schema.NullOr(...).pipe(Schema.withDecodingDefault(...))` pattern in `config.ts`):

- `browse.command: Schema.optional(Schema.NonEmptyString)` (env override: `BROWSE_COMMAND`, e.g. `~/.local/bin/browse` or `browse`; apply `expandHome` - not `resolvePath` - at config load so bare commands like `browse` still resolve via `PATH` when `StdioClientTransport` spawns with `shell: false`).
- `browse.args: Schema.NullOr(Schema.Array(Schema.NonEmptyString))` (default `["mcp"]`).
- `browse.timeoutSeconds: Schema.Int` (`1..300`, default `60`).
- When `browse.command` is unset, `BrowseService` runs cleanly in disabled mode (zero child processes spawned; `browse_tools` and `browse_call` return a clear message explaining `browse.command` / `BROWSE_COMMAND` is not configured).

### `BrowseService` (`packages/server/src/browse/client.ts`)

Uses `@modelcontextprotocol/sdk/client/index.js` (`Client`) + `@modelcontextprotocol/sdk/client/stdio.js` (`StdioClientTransport`, `stderr: "pipe"`, `maxBufferSize: 32 * 1024 * 1024` so large Retina PNG frames do not overflow the SDK's 10 MiB default buffer, passing `process.env` filtered to defined string values to match `HostEnvironment`):

- **Lazy connect, ownership & crash recovery:**
  - Connects on first tool call under a `Semaphore.make(1)` connection lock with a `15 seconds` connect timeout (closing the transport if `connect()` fails or is interrupted so a hung child never leaks or holds the semaphore).
  - Registers a single service-scoped `Effect.addFinalizer` at layer construction that sets `isShuttingDown = true`, acquires the connection semaphore, and closes the active client cleanly on shutdown.
  - Hooks `client.onclose` (never `transport.onclose`, which would overwrite `Protocol._onclose` and hang in-flight requests), guarded by connection identity (`if (active === conn)`), clearing the cached client and tool list so the next call transparently spawns a fresh child without replaying the failed action.
  - Continuously drains `transport.stderr` (bounded line buffer) and logs lines under `{ stderr: line }` (with `redactSecrets`) so `TelemetryLayer`'s `SENSITIVE_KEYS` strips them from OTLP exports.
- **Health status:** Exposes `getHealth(): Effect.Effect<{ status: "disabled" | "idle" | "connected" | "error" }>` reading cached state directly (never acquiring the connection semaphore or triggering lazy connect). Exposed on `GET /health` as an informational `browse` field representing MCP proxy state (never degrades `/health` to `503`).
- **Typed `BrowseError`:** `reason: "disabled" | "connection_failed" | "tool_failed" | "timeout"`.
- **Methods:**
  - `listTools()` -> follows `nextCursor` pagination across `client.listTools()`, caches the result per live connection, and invalidates on disconnect.
  - `callTool(options: { tool: string, arguments?: Record<string, unknown>, timeoutSeconds?: number })` -> serialized behind a single-permit call semaphore so concurrent turns do not fight over one browser tab. Passes `{ timeout: timeoutSeconds * 1000, signal }` as the **third** argument (`RequestOptions`) to `client.callTool(params, undefined, options)` (clamping `timeoutSeconds` to `1..300`, defaulting to `config.browse.timeoutSeconds`), so calls > 60s do not hit the SDK's 60s default and `/stop` or timeouts immediately send `notifications/cancelled`.
  - Narrows `"content" in result`, checks `result.isError`, maps SDK `outputSchema` / `structuredContent` validation errors to `tool_failed`, and serializes `structuredContent`, `resource`, `resource_link`, or `audio` blocks into concise text rather than dropping them.
- **Screenshot validation, artifact persistence & resizing:**
  - For each MCP `image` content block (`{ type: "image", data, mimeType }`), normalize `mimeType` (`mimeType.split(";", 1)[0].trim().toLowerCase()`), accept only `image/png`, `image/jpeg`, or `image/webp`, and validate base64 explicitly (strip whitespace, verify non-empty `/^[A-Za-z0-9+/]*={0,2}$/` and `length % 4 === 0`).
  - Lazily create `<dataDir>/artifacts`, save full-resolution decoded bytes to `<timestamp>-<random/counter>-<index>.<ext>`, and run the bytes through the existing `fitInputImage` (`runtime/images.ts`) **before** placing `{ type: "image", data, mimeType }` (using the `data` and `mimeType` returned by `fitInputImage`, since it may re-encode) into `ToolExecutionResult.output` (preventing oversized Retina screenshots from exceeding provider limits and permanently wedging a session). If fitting fails, omit the image block and return only the saved artifact path and note.

### Agent Extension (`browseExtension` in `packages/server/src/browse/extension.ts`)

Installed in `PiDurableService`'s `createRegistry()` (depending on `BrowseService` below `PiDurableService` - strictly acyclic; expose `BrowseService.layerDisabled` for existing unit tests; applies to native `pi-ai` providers, since CLI providers execute their own local tools) with tool descriptions in `packages/server/prompts/tools/` (`browse-tools.md`, `browse-call.md`, loaded via `prompts.ts`):

- **`browse_tools` (`replay: "safe"`):** Lists live OpenCode Browse MCP tools (`name`, `description`, `inputSchema`), keeping default prompt overhead small on non-browser turns.
- **`browse_call` (`replay: "unsafe"`, `executionMode: "sequential"`):** `{ tool: string, arguments?: Record<string, unknown>, timeoutSeconds?: number }` - wires `ChordContext.abortSignal` into `runPromise(effect, { signal: context.abortSignal })` (matching `runtime/cli-extension.ts`) and invokes `BrowseService.callTool`.

### Binary `OutboundFile` & Inline Discord Screenshots

- **Transport (`discord/transport.ts` & `discord/client.ts`):** Widen `OutboundFile.content` from `string` to `string | Uint8Array` and update `toMessageOptions` in `discord/client.ts` to build `new AttachmentBuilder(typeof file.content === "string" ? Buffer.from(file.content, "utf8") : Buffer.from(file.content), { name: file.name })`.
- **Turn events (`runtime/pi-durable.ts`):** Extend `TurnEvent.ToolResult` with optional `images?: ReadonlyArray<{ readonly name: string; readonly mimeType: string; readonly data: Uint8Array }>` (omitted when empty to satisfy `exactOptionalPropertyTypes`), populated **only** from `browse_call` `ToolResultEntry` image blocks (never from `read`, so reading a local image on disk does not unexpectedly post it to Discord). Enforce cumulative per-turn caps of **4 images** and **8 MiB total** across all `browse_call` results in the turn.
- **Crash recovery (`settledEvents` in `runtime/pi-durable.ts`):** When `startTurn` / `resumeTurn` takes the `wasSettledBefore` settled path, paginate `(submission.entry, submission.answer)` (e.g. via `entriesAfter`, falling back to answer-only if `submission.entry` is undefined) to scan `ToolResultEntry` records for `browse_call` image blocks and emit `TurnEvent.ToolResult` before `Completed` so a crash between answer commit and Discord delivery does not drop screenshots.
- **Inline upload & fallback (`discord/streamer.ts`):** Accumulate turn images in `streamTurn` and **append** them to the final chunk's existing `part.files` (`[...part.files, ...imageFiles]`), keeping the combined payload (`response.md` + images) within **8 MiB** (safely under Discord's **10 MiB** unboosted bot upload limit including multipart overhead). Classify HTTP `413` as non-retryable, and if a Discord send/edit with image attachments fails, fall back to sending the reply without the images (preserving `response.md` and the text answer so the turn always delivers and completes cleanly).

---

## 2. Phase 4B - External Uptime Heartbeat Ping (`packages/server/src/alerts.ts`)

Implements §3 of [005-observability.md](./005-observability.md) so an external uptime monitor alerts you if the Mac mini loses power, loses internet, crashes, or stays disconnected from Discord.

### Config (`config.ts` & `config.example.yaml`)

- Add optional `heartbeatUrl: Schema.optional(Schema.RedactedFromValue(Schema.NonEmptyString, { label: "heartbeatUrl" }))` (env override: `HEARTBEAT_URL`).
- Validate at config load that `Redacted.value(heartbeatUrl)` parses as a valid `http:` or `https:` `URL`; on failure, fail fast with a `ConfigError` message that **never echoes the URL**.

### Heartbeat Loop (`alerts.ts`)

- **Connection-state race fix:** Update `isConnected` immediately at the Discord event boundary (`ClientReady` / `ShardDisconnect` / `ShardReconnecting` / `ShardReady`, before any async startup-notice filesystem or database I/O) so an early disconnect cannot be overwritten by a slower `connected` handler.
- **Scoped 5-minute loop:** When `heartbeatUrl` is configured, fork a scoped fiber waiting on `writerOpen.await`, then running `pingWhileConnected` on `Schedule.spaced("5 minutes")` (sending one immediate ping on first ready and every 5 minutes thereafter **only while `isConnected` is true**). Also trigger an immediate background ping inside `reconnected` (alongside `writeWatermark`) so brief disconnects do not leave an up-to-10-minute gap.
- **Privacy & socket cleanup:**
  - Run each ping under `Effect.provideService(HttpClient.TracerDisabledWhen, () => true)` so Effect's `HttpClient` never records `url.full` / `url.path` on OTel spans or sends `traceparent` headers.
  - Wrap each ping in `Effect.scoped` with `HttpClient.withScope` (draining/discarding the response body on both 2xx and non-2xx) with a `10 seconds` timeout.
  - On any non-2xx status, timeout, or network error, log at `warning` with **only** `{ status }` or `{ reason: error.reason._tag }` / `{ reason: "timeout" }` - never `error.message` or `errorForLog(error)`.
- Provide `FetchHttpClient.layer` on `AlertsService.layer` and expose `AlertsService.layerWithoutHttp` for deterministic unit tests.

---

## 3. Phase 4C - macOS `launchd` LaunchAgent (`launchd/` & `scripts/`)

Keeps `beansie-bot` running 24/7 as a user `LaunchAgent` on this Mac mini with clean `SIGTERM` shutdown and stable binary paths.

### Plist Template (`launchd/com.beansie-bot.server.plist.template`)

- `Label`: `com.beansie-bot.server`
- `ProgramArguments`:
  ```xml
  <array>
    <string>__NODE_BIN__</string>
    <string>--import</string>
    <string>tsx</string>
    <string>__REPO_ROOT__/packages/server/src/index.ts</string>
  </array>
  ```
  Running `node --import tsx` directly (with `WorkingDirectory = __REPO_ROOT__`) lets `launchd` supervise the single `node` process directly with no `pnpm` wrapper swallowing `SIGTERM`, so `launchctl bootout` triggers clean Effect shutdown (closing SQLite, Discord WebSocket, MCP children, and HTTP server).
- `RunAtLoad`: `<true/>`
- `KeepAlive`: `<true/>`
- `ThrottleInterval`: `<integer>10</integer>`
- `ExitTimeOut`: `<integer>30</integer>` (gives MCP stdio child close + harness close + OTel flush headroom beyond launchd's 20s default).
- `ProcessType`: `<string>Interactive</string>`
- `EnvironmentVariables`: sets explicit `HOME`, `LANG=en_US.UTF-8`, and `PATH` (`__NODE_BIN_DIR__:__HOME__/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`) so `claude`, `codex`, `agy`, `browse`, `git`, `gh`, `shortcuts`, and macOS system utilities resolve under `launchd`. Optionally passes through XML-escaped `CONFIG_PATH` and `OTEL_*` variables if present in the environment when installing.
- `StandardOutPath` / `StandardErrorPath`: `__HOME__/Library/Logs/beansie-bot.stdout.log` and `__HOME__/Library/Logs/beansie-bot.stderr.log` (structured 14-day rotated JSONL logs remain in `<dataDir>/logs/`).

### Installer Script (`scripts/install-launchd.sh`)

- Resolves `NODE_BIN="$(realpath "$(command -v node)")"` (dereferencing ephemeral `fnm`/`nvm` multishell symlinks so reboots do not break the plist) and `REPO_ROOT`, using `|` (not `/`) as the `sed` delimiter.
- Creates `$HOME/Library/LaunchAgents` and `$HOME/Library/Logs` when installing.
- Supports `--dry-run` (renders to a temp file, validates with `plutil -lint`, prints to stdout, and never touches `~/Library/LaunchAgents/com.beansie-bot.server.plist`) and `--uninstall` (`launchctl bootout gui/$(id -u)/com.beansie-bot.server` + remove plist).
- On install/reinstall: validates the rendered temp file with `plutil -lint` **before** atomically moving it into `~/Library/LaunchAgents/com.beansie-bot.server.plist`. Runs `launchctl bootout gui/$(id -u)/com.beansie-bot.server` (ignoring if not loaded), polls `launchctl print gui/$(id -u)/com.beansie-bot.server >/dev/null 2>&1` until it fails (up to 25s) to avoid the macOS `bootout` -> `bootstrap` race, runs `launchctl enable gui/$(id -u)/com.beansie-bot.server`, then `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.beansie-bot.server.plist`.
- Prints the one-time macOS host checklist after install:
  1. Ensure Discord and provider settings live in `~/.config/beansie-bot/config.yaml` (or pass `CONFIG_PATH`), since `launchd` does not load interactive shell profiles.
  2. Keep Mac mini awake: `sudo pmset -a sleep 0 disksleep 0 autorestart 1`.
  3. Grant **Full Disk Access** to `__NODE_BIN__` in _System Settings -> Privacy & Security -> Full Disk Access_ (and confirm **Allow in the Background** under Login Items; re-run `install-launchd.sh` after upgrading Node).
  4. Note that a user `LaunchAgent` (`gui/<uid>`) starts at GUI login (required for OpenCode Browse's browser extension): unattended power-loss recovery requires **Automatic Login** (which requires FileVault off; with FileVault on, log in manually after a power outage).
  5. For code-only restarts: `launchctl kickstart -k gui/$(id -u)/com.beansie-bot.server`.

---

## 4. Module Layout & Golden Tests for Phase 4

```text
launchd/
└── com.beansie-bot.server.plist.template  # Parameterized macOS user LaunchAgent template

scripts/
└── install-launchd.sh                     # Resolves real node path, validates with plutil, bootstraps launchd

packages/server/prompts/tools/
├── browse-tools.md                        # browse_tools tool description
└── browse-call.md                         # browse_call tool description

packages/server/src/
└── browse/
    ├── client.ts                          # BrowseService (@modelcontextprotocol/sdk StdioClientTransport)
    └── extension.ts                       # browseExtension (browse_tools, browse_call)
```

Phase 4 also touches `config.ts` & `config.example.yaml` (`browse.*`, `heartbeatUrl`), `prompts.ts`, `runtime/pi-durable.ts` (install `browseExtension`, surface `browse_call` `images` on `TurnEvent.ToolResult` including `settledEvents`), `discord/transport.ts` & `discord/client.ts` (binary `OutboundFile`, non-retryable `413`), `discord/streamer.ts` (append turn images within 8 MiB budget + text-only fallback on upload failure), `alerts.ts` (`heartbeatUrl` 5-minute ping while connected, immediate `isConnected` updates, tracer disabled), `http.ts` (informational `browse` health field), `index.ts` (wire `BrowseService.layer` into `RuntimeLive`), and existing test fixtures (`discord/testing.ts`, `runtime/pi-durable.test.ts`, `memory/extension.test.ts`, `memory/dream.test.ts`, `http.test.ts`, `config.test.ts`).

### Golden Tests for Phase 4 (per `beansie-tests`)

1. **`browse/browse.test.ts` - `BrowseService` (stdio MCP), `browseExtension` & inline Discord screenshots:**
   - Spawns an in-repo mock stdio MCP server (`@modelcontextprotocol/sdk` `Server` + `StdioServerTransport`) verifying disabled mode when `browse.command` is unset, lazy connect, `listTools` pagination + caching, `browse_call` text + base64 PNG persistence to `<dataDir>/artifacts/` + `fitInputImage` resizing, `>60s` `RequestOptions.timeout` + abort-signal cancellation, sequential execution, `client.onclose` reconnect after child crash (with connection-identity guard), and shutdown cleanup.
   - Verifies a `pi-durable` (`faux`) turn emits `TurnEvent.ToolResult.images` for `browse_call` (and **not** for `read`), recovers screenshots through `settledEvents` after a simulated crash before delivery, appends images alongside `response.md` within the 8 MiB budget, and falls back to text-only delivery if Discord rejects the image upload.
   - Verifies `GET /health` reports `browse.status` without returning `503` when `browse` is `"disabled"` or `"idle"`.
2. **`alerts.test.ts` (extended) - External heartbeat ping:**
   - Uses a mock `HttpClient` + `TestClock` to verify `heartbeatUrl` sends `GET` on first `connected`, every 5 minutes while connected, and on `reconnected`; stops during `reconnecting` (including a `reconnecting` interleaved with `connected` startup I/O); handles HTTP/network errors without failing; and omits the URL from both logs and exported OTel spans.
3. **Config & plist validation (`config.test.ts` + `install-launchd.sh --dry-run`):**
   - Verifies `heartbeatUrl` rejects non-`http(s)` URLs without echoing the URL and redacts its value, `browse.*` defaults/bounds/`~/` expansion validate cleanly, and `scripts/install-launchd.sh --dry-run` prints a valid plist passing `plutil -lint` without writing to `~/Library/LaunchAgents/`.
