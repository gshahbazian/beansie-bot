# `beansie-bot` - Implementation Overview & Technology Stack

> Companion to [001-project-spec.md](./001-project-spec.md).  
> Defines the concrete runtime, libraries, package versions (verified on npm as of December 2026), Effect service graph, and implementation details for building `beansie-bot` on this Mac mini.

---

## 1. Runtime & Core Stack Summary

| Layer                                   | Library / Technology                                                                              | Verified Version                                        | Role in `beansie-bot`                                                                                                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **JS/TS Runtime**                       | **Node.js** (`v26.14.0` installed)                                                                | `26.x`                                                  | Executes the server with native ESM, `WebSocket`, `node:sqlite`, and first-class `@earendil-works/pi-durable` Node adapters.                                                                       |
| **Package Manager**                     | **`pnpm`** (`12.26.0` installed)                                                                  | `12.26.0`                                               | Strict pnpm workspace (`pnpm-workspace.yaml`) managing root tooling and sub-packages (`packageManager: "pnpm@12.26.0"`).                                                                           |
| **Linting & Formatting**                | **`oxlint`** + **`@cloudflare/oxlint-config`** + **`@oxlint/plugins`** + **`tsrs`** + **`oxfmt`** | `1.97.0` / `0.2.0` / `1.97.0` / `7.1.0-rc.2` / `0.82.0` | Strict type-aware linting using Cloudflare's Oxlint defaults, vendored Effect rules (`dmmulroy/anti-slop/src/effect`) scoped to Effect sub-packages, and formatting with `oxfmt`.                  |
| **Application Framework & HTTP Server** | **`effect`** + **`@effect/platform-node`**                                                        | `4.2.1`                                                 | Core concurrency, structured lifecycle (`Layer.scoped`), typed errors, config, `effect/http-api` / `effect/http` server, SSE streaming, cron/schedules, and `effect/process`.                      |
| **Gateway SQLite Layer**                | **`@effect/sql-sqlite-node`** (`effect/sql`)                                                      | `4.2.1`                                                 | Typed SQLite (WAL) access and migrations for `gateway.db` (Discord bindings, FTS5 history, scheduled jobs, T3 threads, audit logs, dream runs).                                                    |
| **Durable Agent Harness**               | **`@earendil-works/pi-durable`**                                                                  | `1.8.0`                                                 | Crash-safe multi-session conversation runtime on SQLite (`/storage/sqlite/node`), entry-level conversation forking, tool-call checkpointing, `/codemode`, and `/tool-search`.                      |
| **Unified LLM Providers**               | **`@earendil-works/pi-ai`**                                                                       | `1.8.0`                                                 | Unified streaming & model discovery across Anthropic, OpenAI, Google Gemini, OpenRouter, and custom OpenAI-compatible endpoints (API keys + OAuth) with cross-provider thinking-block translation. |
| **Discord Client**                      | **`discord.js`**                                                                                  | `14.28.1`                                               | Outbound Gateway WebSocket client, REST message/thread/attachment APIs, slash commands, typing indicators, and reactions.                                                                          |
| **Real Browser Automation**             | **`@opencode/browse`** (`anomalyco/browse`)                                                       | `0.3.1`                                                 | Native Rust CLI/MCP server + localhost relay (`127.0.0.1:19988`) + Chrome/Brave/Arc/Edge extension (`chrome.debugger` / CDP) driving your real logged-in browser profile.                          |
| **MCP Client**                          | **`@modelcontextprotocol/sdk`**                                                                   | `1.32.2`                                                | Connects `beansie-bot` over `stdio` to `@opencode/browse` (and optionally over Streamable HTTP to T3 Code's MCP server).                                                                           |
| **Coding Orchestration**                | **Local `t3` CLI** (`/Users/gabe/.local/bin/t3`)                                                  | local                                                   | Spawns, monitors, and messages T3 Code worktree threads (`t3 thread start/send/show/list --json`), bound 1:1 to Discord threads.                                                                   |
| **Config & Validation**                 | **`effect/schema`** + **`yaml`**                                                                  | `4.2.1`                                                 | Runtime schema validation for `config.yaml`, HTTP API payloads, SQLite rows, tool inputs, and dream consolidation outputs.                                                                         |

---

## 2. Why Node.js 26 + Effect 4.2 + `pi-durable` 1.8

1. **First-class native Node adapters across every library:**
   - `@earendil-works/pi-durable@1.8.0` ships dedicated Node subpaths: `@earendil-works/pi-durable/storage/sqlite/node`, `@earendil-works/pi-durable/env/node`, and `@earendil-works/pi-durable/images/pi-images/node`.
   - `effect@4.2.1` ships lockstep `@effect/platform-node@4.2.1` and `@effect/sql-sqlite-node@4.2.1`.
   - `discord.js@14.28.1` runs natively on Node 26.
2. **Effect 4 consolidates the core platform into `effect`:**
   - HTTP server & schema-first APIs live in `effect/http` and `effect/http-api`.
   - SQL client primitives live in `effect/sql`.
   - Schema validation lives in `effect/schema`.
   - Subprocess spawning (`bash`, `t3`, `claude`, `codex`, `git`) lives in `effect/process`.
   - Structured concurrency (`Fiber`, `Queue`, `PubSub`, `Schedule`, `Cron`, `Stream`) handles Discord streaming, `/stop` cancellation, per-channel scheduled timers, and background watchers cleanly under one root `Layer`.

---

## 3. Effect Service & Layer Architecture

Every subsystem in `beansie-bot` is modeled as a typed Effect service wired via `Layer` composition, with `Layer.scoped` guaranteeing clean resource acquisition and graceful shutdown on `SIGINT`/`SIGTERM`:

```mermaid
flowchart TB
    Main["MainRuntime (NodeRuntime.runMain)"] --> HttpLayer["HttpServerLayer (effect/http-api on 127.0.0.1:4242)"]
    Main --> DiscordLayer["DiscordService (Layer.scoped -> discord.js Gateway)"]
    Main --> SchedulerLayer["SchedulerService (Background Fiber -> per-channel timers)"]
    Main --> T3WatcherLayer["T3WatcherService (Background Fiber -> active T3 threads)"]

    HttpLayer --> Orchestrator["AgentOrchestrator"]
    DiscordLayer --> Orchestrator
    SchedulerLayer --> Orchestrator
    HttpLayer --> DreamService["DreamService (Nightly / POST /dream)"]
    SchedulerLayer --> GatewayDb["GatewayDb (@effect/sql-sqlite-node)"]
    T3WatcherLayer --> T3Service["T3CodeService"]
    T3WatcherLayer --> DiscordLayer

    Orchestrator --> PiDurable["PiDurableService (@earendil-works/pi-durable)"]
    Orchestrator --> BackendRouter["BackendRouter (@earendil-works/pi-ai + CLI adapters)"]
    Orchestrator --> MemoryService["MemoryService (memory/*.md + FTS5)"]
    Orchestrator --> ToolRegistry["ToolRegistry"]

    ToolRegistry --> HostEnv["HostEnvironmentService (pi-durable CodingTools: bash, read, write, edit -> local Mac mini)"]
    ToolRegistry --> BrowseMcp["BrowseMcpService (@modelcontextprotocol/sdk -> @opencode/browse)"]
    ToolRegistry --> T3Service
    ToolRegistry --> MemoryService
    ToolRegistry --> SchedulerLayer

    PiDurable --> PiDb[("pi-durable.db")]
    GatewayDb --> GwDb[("gateway.db")]
    MemoryService --> GatewayDb
    DreamService --> GatewayDb
    DreamService --> MemoryService
    DreamService --> BackendRouter
    DreamService --> DiscordLayer
```

### Core Effect Services

1. **`AppConfig`**
   - Loads `config.yaml` + environment variables (`DISCORD_BOT_TOKEN`, provider API keys, `DATA_DIR`, `PORT`) and validates everything at boot via `effect/schema`.
   - Fails fast with clear schema error formatting on misconfiguration.

2. **`GatewayDb` (`@effect/sql-sqlite-node`)**
   - Opens `<DATA_DIR>/gateway.db` in SQLite WAL mode (`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;`).
   - Runs versioned SQL migrations on startup for:
     - `channel_sessions` (channel/thread to `pi-durable` session bindings + fork lineage + model overrides)
     - `message_map` + `message_fts` (FTS5 virtual table mapping every `discord_message_id` to `(session_id, entry_id)`)
     - `scheduled_jobs` + `scheduled_job_runs` (per-channel timer definitions, `next_run_at`, run history)
     - `t3_threads` (1:1 `t3_thread_id` ↔ `discord_thread_id` bindings)
     - `tool_audit` (structured execution log of bash, browser, and T3 tool calls)
     - `dream_runs` (nightly consolidation watermarks and git commit SHAs)

3. **`PiDurableService` (`@earendil-works/pi-durable@1.8.0`)**
   - Initialized via `Layer.scoped` using:
     - `@earendil-works/pi-durable/storage/sqlite/node` against `<DATA_DIR>/pi-durable.db`
     - `@earendil-works/pi-durable/env/node`
     - `@earendil-works/pi-durable/images/pi-images/node` for multimodal attachment handling
   - Exposes Effect-wrapped operations:
     - `createSession(opts)` - create root session for a Discord channel, fresh thread, or scheduled job
     - `forkSession(parentSessionId, entryId)` - fork a durable session at an exact message checkpoint when a Discord thread is created on a channel message
     - `sendMessage(sessionId, input)` - returns an Effect `Stream` of turn events (text deltas, tool calls, tool results, completion)
     - `abortTurn(sessionId)` - interrupts the active `Fiber` and cancels running tools on `/stop`
   - Uses `@earendil-works/pi-durable/tool-search` and `@earendil-works/pi-durable/codemode` so tool definitions scale cleanly as MCP servers grow.

4. **`BackendRouter` (`@earendil-works/pi-ai@1.8.0` + CLI Adapters)**
   - Resolves the active model for any turn using precedence: `session.model_override` → `job.model_override` → `channel.default_model` → `config.models.default`.
   - **Native `pi-ai` backends:** Direct wire adapters for `anthropic/*`, `openai/*`, `google/*`, `openrouter/*`, and custom OpenAI-compatible models, using either env API keys or `@earendil-works/pi-ai/oauth` tokens.
   - **CLI adapters (`cli/claude`, `cli/codex`):** Implemented with `effect/process`, streaming NDJSON output (`claude -p --output-format stream-json --verbose`, `codex exec --json`) into the same internal event stream shape so any channel, session, or nightly dream pass can switch between APIs and CLIs seamlessly.

5. **`DiscordService` (`discord.js@14.28.1`)**
   - Managed via `Layer.scoped`: logs into the Discord Gateway on startup, registers guild slash commands via `REST` + `Routes.applicationGuildCommands`, and cleanly calls `client.destroy()` on shutdown.
   - **Allowlist Gate:** Drops all events where `userId` is not in `config.discord.allowedUserIds`.
   - **Message & Thread Router:**
     - Channel message → resolves channel's root `session_id` in `channel_sessions`, sends prompt, records both user and assistant `discord_message_id → (session_id, entry_id)` rows in `message_map`.
     - Unbound thread's first message → inspects `thread.id` / `fetchStarterMessage()`:
       - If `starterMessageId` exists in `message_map`: calls `PiDurableService.forkSession(parentSessionId, entryId)`, binds the thread (`kind = 'fork'`), reacts with `🌿`, and runs the turn on the forked branch.
       - Otherwise: creates a fresh root session (`kind = 'fresh'`).
     - Thread bound to `kind = 't3_code'` → forwards message straight to `T3CodeService.send(t3ThreadId, content)`.
   - **Throttled Streamer (`effect/Stream`):** Uses Effect's `Stream.throttle` / `Schedule.spaced('800 millis')` to batch text deltas into `message.edit()` calls safely inside Discord's rate limits, splits replies past 2,000 characters on paragraph/code-fence boundaries, attaches files/screenshots, and updates status reactions (`👀` → `⚙️` → `✅` / `❌`).

6. **`BrowseMcpService` (`@opencode/browse@0.3.1` + `@modelcontextprotocol/sdk@1.32.2`)**
   - Uses `StdioClientTransport` from `@modelcontextprotocol/sdk` to spawn the local `browse` binary (installed from `@opencode/browse` or `https://opencode.ai/browse/install`).
   - Connects automatically to the `browse` local relay (`127.0.0.1:19988`, pairing-key authenticated) and the Chrome/Brave/Arc/Edge extension using `chrome.debugger` (CDP).
   - Discovers tools dynamically via MCP `listTools()` and registers them into `ToolRegistry`:
     - Navigates and interacts inside your real logged-in browser profile in a collapsed background **"Agents"** tab group.
     - Surfaces full-page screenshots and captured artifacts so `DiscordService` uploads them inline into the active channel/thread.
     - Detects human handoff states (login / 2FA / payment prompts) and posts a Discord mention so you can complete the handoff and click _Continue_.

7. **`HostEnvironmentService` (`@earendil-works/pi-durable/tools` + `/env/node`)**
   - Lives directly inside **`packages/server`** (`packages/server/src/runtime/host-env.ts`) and runs directly on this Mac mini inside the `beansie-bot` server process.
   - Installs `pi-durable`'s built-in **`CodingTools`** extension (`bash`, `read`, `write`, `edit`) backed by **`@earendil-works/pi-durable/env/node`**, so `beansie-bot` gets battle-tested shell execution, file editing, and multimodal image reading with native `pi-durable` checkpointing and crash recovery.
   - Decorates the local host environment to add:
     - **Per-channel working directory:** Defaults `cwd` to the channel's `default_project_path` (or `$HOME`).
     - **Audit logging:** Records every `bash` command, exit code, duration, and large-output artifact path in `gateway.db`'s `tool_audit` table.
     - **Secret hygiene:** Strips `beansie-bot`'s own `DISCORD_BOT_TOKEN` and provider API keys from child shell environments while preserving your normal user `PATH`, git/gh auth, and local tools.
     - **Cancellation & timeouts:** Ties subprocess lifecycles to the turn's Effect `Fiber` / `AbortSignal` so `/stop` in Discord kills runaway scripts immediately.

8. **`T3CodeService` & `T3WatcherService`**
   - Wraps `/Users/gabe/.local/bin/t3` via `effect/process`:
     - `start(project, message, opts)` → `t3 thread start ... --worktree ... --branch ... --json`
     - `send(threadId, message)` → `t3 thread send <id> <msg> --json`
     - `show(threadId, limit)` → `t3 thread show <id> --messages <n> --json`
     - `list(project)` → `t3 thread list --project <path> --json`
   - Optionally connects via `@modelcontextprotocol/sdk` (`StreamableHTTPClientTransport`) to T3 Code's native HTTP MCP endpoint for `t3_project_list`, `scratch: true` threads, and `t3_thread_interrupt`.
   - `T3WatcherService` runs a background Effect fiber on `Schedule.spaced('15 seconds')` while any row in `t3_threads` has `status IN ('running', 'waiting')`, streaming completions, diffs, errors, and waiting-for-answer prompts into the bound Discord thread.

9. **`SchedulerService` (Per-Channel Scheduled Work)**
   - Uses Effect's built-in `Cron` parser (`Cron.parse`, `Cron.next`) plus interval and one-shot support.
   - Runs a background Effect fiber on `Schedule.spaced('15 seconds')` querying `scheduled_jobs WHERE enabled = 1 AND next_run_at <= now`.
   - Claims each due job transactionally in `GatewayDb`, checks overlap guards against `scheduled_job_runs`, computes the next `next_run_at`, opens/resolves the Discord thread (`new_thread` | `dedicated_thread` | `channel`), and forks a full `AgentOrchestrator` turn on its own supervised `Fiber`.

10. **`MemoryService` & `DreamService`**
    - `MemoryService` loads `<DATA_DIR>/memory/{MEMORY.md,projects.md,environment.md,short-term.md}` via Effect `FileSystem`, enforces token/byte budgets, provides `note_short_term` (atomic write to `short-term.md`), and provides `search_history` (SQLite FTS5 query on `message_fts`).
    - `DreamService` executes the consolidation pipeline (triggered by `POST /dream`, `/dream`, or the 03:00 `launchd` timer):
      1. Queries all transcripts since `dream_runs.watermark_timestamp`, grouped by channel and fork lineage.
      2. Verifies clean `git` state in `<DATA_DIR>/memory/`.
      3. Runs the configured `dream` model (`BackendRouter`) with a structured `effect/schema` output contract returning updated file contents + changelog summary.
      4. Validates byte/line budgets, writes files atomically, writes `dream-log/YYYY-MM-DD.md`, runs `git add -A && git commit` via `effect/process`, updates `dream_runs`, and posts the summary + `git diff --stat` to `#dream-log`.

11. **`HttpServerLayer` (`effect/http-api` + `@effect/platform-node`)**
    - Serves schema-validated HTTP endpoints on `127.0.0.1:4242` with auto-generated OpenAPI spec:
      - `GET /health`
      - `GET /sessions`, `GET /sessions/:id`, `POST /sessions/:id/messages`, `POST /sessions/:id/fork`
      - `GET /sessions/:id/events` (SSE via `effect/http` streaming `Stream`)
      - `GET /schedules`, `POST /schedules`, `PATCH /schedules/:id`, `DELETE /schedules/:id`, `POST /schedules/:id/run`
      - `POST /dream`

---

## 4. pnpm Workspace & Dependency Blueprint

`beansie-bot` uses a lean **pnpm workspace** (`pnpm-workspace.yaml`) split strictly at real runtime/tooling boundaries:

```text
beansie-bot/
├── pnpm-workspace.yaml            # packages: ["packages/*"]
├── package.json                   # Root workspace scripts, shared devDependencies (oxlint, oxfmt, tsrs, typescript)
├── oxlint.config.ts               # Cloudflare defaults + @beansie/oxlint-effect applied to Effect sub-packages
├── tsconfig.base.json             # Shared strict TypeScript compiler options
├── docs/
│   ├── 001-project-spec.md
│   └── 002-implementation-overview.md
└── packages/
    ├── oxlint-effect/             # @beansie/oxlint-effect - vendored dmmulroy/anti-slop/src/effect rules (MIT)
    │   ├── package.json           # Depends only on @oxlint/plugins@^1.97.0
    │   └── src/
    │       ├── index.ts
    │       ├── rules/             # 5 Effect rules + unit tests
    │       └── shared/
    │           └── tagged-values.ts
    └── server/                    # @beansie/server - Effect HTTP server, Discord gateway, pi-durable, scheduler, tools
        ├── package.json
        ├── tsconfig.json
        └── src/
```

Future sub-packages (such as a `packages/cli` client or `packages/web` dashboard sharing `HttpApi` schemas via `packages/shared`) slot into `packages/*` cleanly, with Effect lint rules enabled only on packages that use Effect.

### Root `package.json` Blueprint

```json
{
  "name": "beansie-bot",
  "private": true,
  "type": "module",
  "packageManager": "pnpm@12.26.0",
  "engines": {
    "node": ">=22.18.0"
  },
  "scripts": {
    "dev": "pnpm --filter @beansie/server dev",
    "start": "pnpm --filter @beansie/server start",
    "typecheck": "pnpm -r typecheck",
    "lint": "oxlint --type-aware --deny-warnings",
    "lint:fix": "oxlint --type-aware --fix",
    "fmt": "oxfmt",
    "fmt:check": "oxfmt --check",
    "test": "pnpm -r test",
    "check": "pnpm fmt:check && pnpm lint && pnpm typecheck && pnpm test"
  },
  "devDependencies": {
    "@beansie/oxlint-effect": "workspace:*",
    "@cloudflare/oxlint-config": "^0.2.0",
    "@types/node": "^22.0.0",
    "oxfmt": "^0.82.0",
    "oxlint": "^1.97.0",
    "tsrs": "^7.1.0-rc.2",
    "tsx": "^4.19.0",
    "typescript": "^5.8.0",
    "vitest": "^3.1.0"
  }
}
```

### `packages/server/package.json` Dependencies

```json
{
  "name": "@beansie/server",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "tsx watch src/index.ts",
    "start": "tsx src/index.ts",
    "typecheck": "tsc --noEmit",
    "test": "vitest run"
  },
  "dependencies": {
    "@earendil-works/pi-ai": "^1.8.0",
    "@earendil-works/pi-durable": "^1.8.0",
    "@effect/platform-node": "^4.2.1",
    "@effect/sql-sqlite-node": "^4.2.1",
    "@modelcontextprotocol/sdk": "^1.32.2",
    "discord.js": "^14.28.1",
    "effect": "^4.2.1",
    "yaml": "^2.7.0"
  }
}
```

### Local Companion Tools (Installed Once on This Mac Mini)

- **OpenCode Browse:** `@opencode/browse` (`0.3.1`) via `curl -fsSL https://opencode.ai/browse/install | bash` (or `pnpm add -g @opencode/browse && browse install`) + the Chrome Web Store extension.
- **T3 Code CLI:** Already installed at `/Users/gabe/.local/bin/t3`.
- **Optional Local LLM CLIs:** Already installed at `/Users/gabe/.local/bin/claude` and `/Users/gabe/.local/bin/codex`.

---

## 5. Linting, Formatting & Vendored Effect Rules

- **Package Manager (`pnpm@12.26.0`):** Pinned via `packageManager` in root `package.json`, with `pnpm-lock.yaml` committed and `pnpm check` as the single verification command (`fmt:check` + `lint` + `typecheck` + `test`).
- **Base Linting (`oxlint` + `@cloudflare/oxlint-config` + `tsrs`):**
  - Uses Cloudflare's shared strict defaults (`https://github.com/cloudflare/oxlint-config`, `@cloudflare/oxlint-config@0.2.0`) with type-aware rules backed by `tsrs` (`--type-aware --deny-warnings`).
- **Vendored Effect Rules (`packages/oxlint-effect`):**
  - Vendored strictly from `https://github.com/dmmulroy/anti-slop/tree/main/src/effect` (MIT-licensed, self-contained, depends only on `@oxlint/plugins@1.97.0`).
  - Registers the 5 Effect-specific rules as a custom JS plugin (`anti-slop-effect`) and applies them via `oxlint.config.ts` `overrides` exclusively to sub-packages that use Effect (`packages/server/src/**/*.ts`, plus any future Effect sub-packages):
    1. `anti-slop-effect/no-manual-effect-error-tag`
    2. `anti-slop-effect/no-manual-tag-comparison`
    3. `anti-slop-effect/no-manual-tagged-construction`
    4. `anti-slop-effect/no-service-constructor-imports`
    5. `anti-slop-effect/prefer-effect-match`
  - Root `oxlint.config.ts`:

```ts
import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

const effectPackageGlobs = ["packages/server/src/**/*.ts"];

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [...(cloudflare.ignorePatterns ?? []), "**/dist/**"],
  rules: {
    ...cloudflare.rules,
  },
  overrides: [
    ...(cloudflare.overrides ?? []),
    {
      files: effectPackageGlobs,
      jsPlugins: ["./packages/oxlint-effect/src/index.ts"],
      rules: {
        "anti-slop-effect/no-manual-effect-error-tag": "error",
        "anti-slop-effect/no-manual-tag-comparison": "error",
        "anti-slop-effect/no-manual-tagged-construction": "error",
        "anti-slop-effect/no-service-constructor-imports": "error",
        "anti-slop-effect/prefer-effect-match": "error",
      },
    },
  ],
});
```

- **Formatting (`oxfmt`):** Enforced across all workspace packages via `pnpm fmt` and verified with `pnpm fmt:check`.
- **Type Checking (`tsc --noEmit`):** Strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`) run across all packages via `pnpm typecheck`.

---

## 6. Key Implementation Patterns & Conventions

- **Typed Errors Throughout:** Define `Schema.TaggedError` / `Data.TaggedError` types per boundary (`ConfigError`, `DbError`, `PiDurableError`, `DiscordError`, `BrowseMcpError`, `T3CodeError`, `DreamError`) so retries, Discord error reporting, and HTTP status codes stay explicit.
- **Crash-Safe Write Ordering:**
  1. Persist inbound Discord message + `pi-durable` checkpoint before invoking external side effects.
  2. Persist `scheduled_job_runs` claim and advance `next_run_at` before running a scheduled job's prompt.
  3. Snapshot `memory/` in git before applying any nightly dream edits.
- **Graceful Shutdown & Interruption:** All background fibers (`DiscordService`, `SchedulerService`, `T3WatcherService`, active turns, `BrowseMcpService` stdio transport) live inside the root Effect `Scope`. Stopping the server or sending `/stop` cleanly interrupts in-flight fibers and kills child subprocesses.
- **Testing Strategy (`vitest` + `@earendil-works/pi-durable/testing`):**
  - Unit tests for `GatewayDb` migrations, FTS5 history queries, `SchedulerService` cron/misfire/overlap logic, and `DreamService` validation/git-commit flow using in-memory SQLite + temporary directories.
  - Integration tests for Discord thread-forking routing and `PiDurableService` fork recovery using `@earendil-works/pi-durable/testing` and mock Discord/LLM layers provided via Effect `Layer.mock`.
