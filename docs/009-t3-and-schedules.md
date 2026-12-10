# `beansie-bot` - T3 Code Delegation & Per-Channel Scheduled Work (Phase 3 Blueprint)

> Companion to [001-project-spec.md](./001-project-spec.md) (superseding §8.2's `t3_threads` table and `T3WatcherService` with fire-and-forget delegation via T3 Code's Streamable HTTP MCP server).  
> Verified against `@modelcontextprotocol/sdk@1.32.2` (`Client`, `StreamableHTTPClientTransport`), T3 Code's MCP tool schemas (`t3_project_list`, `t3_thread_launch`, `t3_thread_send`, `t3_thread_read`, `t3_thread_interrupt`), `effect@4.2.1`, `discord.js@14.28.1`, and landed Phase 1 + Phase 2A/2B code on `main` (`8f7439e`).  
> Structured into **Phase 3A (Fire-and-Forget T3 Code Delegation via MCP)** and **Phase 3B (Per-Channel Scheduled Work)** so each part can land and be verified independently.

---

## 1. Phase 3A - Fire-and-Forget T3 Code Delegation via MCP (`packages/server/src/t3/`)

T3 Code threads are **fire-and-forget** from `beansie-bot`: beansie discovers registered T3 Code projects and launches threads through **T3 Code's native Streamable HTTP MCP server**, replying in Discord with the clickable T3 Code link and thread ID. Ongoing monitoring, steering, and replies happen directly in the T3 Code app (with on-demand `t3_show`, `t3_send`, and `t3_stop` tools if you ask beansie to check in or interrupt). No `t3_threads` table, no background polling watcher, and no Discord thread binding are needed.

### Config (`config.ts` & `config.example.yaml`)

Add an optional `t3` section to `AppConfig`:

- `t3.mcpUrl: Schema.optional(Schema.NonEmptyString)` (env override: `T3_MCP_URL`, from T3 Code's `Cmd+K -> Use T3 Code in another app (MCP)`).
- `t3.mcpToken: Schema.optional(Schema.RedactedFromValue(Schema.NonEmptyString))` (env override: `T3_MCP_TOKEN`, sent as `Authorization: Bearer <token>` when set).
- When `t3.mcpUrl` is unset, `T3CodeService` runs cleanly in disabled mode (zero network calls; tool calls and `/t3` return a clear message explaining `T3_MCP_URL` is not configured).

### `T3CodeService` (`packages/server/src/t3/client.ts`)

Uses `@modelcontextprotocol/sdk/client/index.js` (`Client`) + `@modelcontextprotocol/sdk/client/streamableHttp.js` (`StreamableHTTPClientTransport`) with `30 seconds` timeout per tool call and typed `T3CodeError` (`reason: "disabled" | "connection_failed" | "tool_failed" | "invalid_output" | "timeout"`):

- **Lazy connect & reconnect on restart:** Connects on first tool call under a `Semaphore.make(1)` connection lock (sending `Authorization: Bearer <token>` when `mcpToken` is set) and closes cleanly via `Effect.acquireRelease` on shutdown. If T3 Code restarts and invalidates an existing MCP session, closes the stale client and reconnects once on read/idempotent calls (using `clientRequestId` on `t3_thread_launch` so retries never duplicate threads; treats a launch timeout as unknown outcome).
- **Verified T3 Code MCP tools wrapped** (decoding `CallToolResult` JSON payloads with `effect/schema`, checking `result.isError`):
  - `listProjects(options?: { limit?: number, cursor?: number })` -> calls `t3_project_list` -> returns registered T3 Code projects (`projectId`, `name`/`title`, `workspaceRoot`/`path`) so beansie can pick the exact `projectId` without guessing paths.
  - `launchThread(options: { projectId?, scratch?, title, message?, worktree?, branch?, modelSelection?, clientRequestId? })` -> calls `t3_thread_launch` (mapping `worktree` to `workspaceStrategy: { type: "worktree", baseRef: worktree, branch, startFromOrigin: true }`, rejecting `scratch: true` combined with `projectId` or `worktree`) -> returns `{ threadId, title, link }`.
  - `sendThread(options: { threadId, message, mode? })` -> calls `t3_thread_send` (`mode: "auto" | "queue" | "steer" | "restart"`).
  - `readThread(options: { threadId, limit? })` -> calls `t3_thread_read` (`view: "messages"`, `limit: 10`).
  - `interruptThread(options: { threadId, reason? })` -> calls `t3_thread_interrupt`.

### Agent Extension & `/t3` Slash Command

- **`t3Extension` (`packages/server/src/t3/extension.ts`):** Installed in `PiDurableService`'s `createRegistry()` with tool descriptions in `packages/server/prompts/tools/` (`t3-projects.md`, `t3-start.md`, `t3-send.md`, `t3-show.md`, `t3-stop.md`, loaded via `prompts.ts`):
  - `t3_projects` (`replay: "safe"`): lists registered T3 Code projects (`projectId`, name, path) so beansie can resolve a project before calling `t3_start`.
  - `t3_start` (`replay: "unsafe"`): `{ projectId?, scratch?, title, message, worktree?, branch? }` - launches a thread via `T3CodeService.launchThread` and returns `{ threadId, title, link }`.
  - `t3_send` (`replay: "unsafe"`): `{ threadId, message, mode? }` - sends a follow-up message to an existing T3 thread on demand.
  - `t3_show` (`replay: "safe"`): `{ threadId, limit? }` - reads status and recent messages for a T3 thread on demand.
  - `t3_stop` (`replay: "unsafe"`): `{ threadId, reason? }` - interrupts a running T3 thread on demand.
- **`/t3` slash command (`discord/commands.ts`):**
  - Extend `CommandRequest` (`discord/commands.ts` & `discord/client.ts`) with `subcommand: string | null` (`interaction.options.getSubcommand(false)`) and `getIntegerOption(name)` for subcommand-based commands (`/t3` and `/schedule`).
  - `/t3 start title:<str> message:<prompt> [project] [scratch] [worktree] [branch]` - **public** reply showing title and clickable T3 link; replace `PUBLIC_COMMANDS.has(request.name)` with a `(request.name, request.subcommand)` check so `/t3 start` is public while `/t3 projects` stays ephemeral. When `project` is passed, match by `projectId`, name, or path against `listProjects()` (failing clearly if ambiguous or not found).
  - `/t3 projects` - lists registered T3 Code projects (ephemeral, bounded to `MAX_MESSAGE_LENGTH`).

---

## 2. Phase 3B - Per-Channel Scheduled Work (`packages/server/src/watchers/scheduler.ts`)

### Single-Table Schema (`scheduled_jobs`)

Run history lives naturally in the Discord threads created per run, so Phase 3B needs only **one** table (no `scheduled_job_runs` table, no `timezone` column, no `misfire_policy` column, no `interval` kind, no `dedicated_thread` mode):

```sql
CREATE TABLE scheduled_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discord_channel_id TEXT NOT NULL,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('cron', 'once')),
  cron_expr TEXT,
  run_at TEXT,
  thread_mode TEXT NOT NULL DEFAULT 'new_thread' CHECK (thread_mode IN ('new_thread', 'channel')),
  model_override TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  next_run_at TEXT,
  last_run_at TEXT,
  last_status TEXT CHECK (last_status IN ('running', 'completed', 'failed', 'interrupted')),
  last_error TEXT,
  active_message_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

- **Prompt & timestamp validation:**
  - Cap `prompt` at `MAX_MESSAGE_LENGTH` (`2000` chars) on creation so the trigger message is posted verbatim in Discord and survives restart recovery via `DiscordRouter.recoverTurns`.
  - Store all timestamps (`run_at`, `next_run_at`, `last_run_at`, `created_at`, `updated_at`) as canonical 24-char UTC ISO strings (`Schema.DateTimeUtcFromString`) so SQLite `next_run_at <= ?` text comparisons are exact.
- **Schedule & model rules:**
  - **`cron`:** Strict 5-field cron in host local time (`DateTime.zoneMakeLocal()`). Explicitly enforce `expression.trim().split(/\s+/u).length === 5` before calling `Cron.parse` (rejecting 6-field per-second crons that `effect@4.2.1` accepts), and validate with a `try/catch` `Cron.next` check (reusing/extending `parseDreamSchedule` from `config.ts`) so impossible dates like `0 9 31 2 *` fail fast with `400` / validation error.
  - **`once`:** Must be a valid future UTC ISO timestamp (`run_at > now`). After claiming its single run, set `enabled = 0` and `next_run_at = null`.
  - **`modelOverride`:** Validated via `BackendRouter` and allowed **only** for `thread_mode = 'new_thread'` (reject with `400` / validation error in `channel` mode, since `channel` shares the channel's interactive session and `ChannelSessions.resolve` syncs from `binding.modelOverride`).
  - **Missed ticks:** Always coalesce missed ticks to one run (`run_once`) and advance `next_run_at` strictly `> now` (eliminating missed-tick storms and 15-second poll misfire races).
- **Owning channel validation & normalization:**
  - Add `GatewayDb.findChannelBySession(sessionId)` so `schedule_job` resolves the active Discord channel server-side from `String(api.conversationId)` (returning a clear error for unbound HTTP sessions).
  - **Private-thread guard:** Reject `schedule_job` (verifying `channel.type` / `parent.isText` via `fetchChannel(binding.discordChannelId)`, since `channel_sessions` does not store Discord channel types) and `/schedule` when invoked inside a `PrivateThread` (or any thread whose parent is not `GuildText`) **before** normalization (matching `/fork`'s guard so private-thread prompts never post into a public parent or sibling thread).
  - Normalize public-thread invocations to the owning `GuildText` channel (`channel.parent.id` in commands; `binding.parentChannelId ?? binding.discordChannelId` in `schedule_job`).
  - On `POST /schedules`, enforce `GuildText` unconditionally for both `new_thread` and `channel` modes (using `fetchChannel` exposed on `DiscordService` / attached executor; return `503` if Discord is disabled or not yet ready).
  - Scope all chat mutations (`pause`, `resume`, `delete`, `run`) by **both** `(discordChannelId, jobId)`.

### Acyclic Wiring, Recovery & Execution (`SchedulerService`)

Follow Phase 2B's `DreamService` pattern (`discord/client.ts:431`) to keep layers strictly acyclic:

- `SchedulerService` sits below `PiDurableService`, depending only on `GatewayDb` and `BackendRouter` (zero `DiscordService` dependency cycle).
- `SchedulerService` exposes `attachExecutor(executor)` (providing both run execution and `fetchChannel`) backed by a `Ref` + readiness `Latch`. Inside `DiscordService.connect()`, on `Events.ClientReady`, run in exact order: (1) pre-admission startup reconciliation, (2) `router.recoverTurns`, (3) `attachExecutor` (opening the readiness latch). Polling never starts while Discord is disabled or connecting.
- **Startup reconciliation & atomic turn/job settlement:**
  - Before opening the polling latch, mark any `scheduled_jobs` row with `last_status = 'running'` where `active_message_id IS NULL` or no unfinished `discord_turns` row exists for `active_message_id` as `last_status = 'interrupted'`, `last_error = 'interrupted_by_restart'`, `active_message_id = null`. (If an unfinished `discord_turns` row exists, leave `last_status = 'running'` and `active_message_id` intact so `DiscordRouter.recoverTurns` owns finalization without allowing an overlapping run.)
  - Make `GatewayDb.completeTurn(discordMessageId, outcome)` settle `discord_turns` and any matching `scheduled_jobs` row (`WHERE active_message_id = ?`) in **one single SQLite transaction**, automatically covering `deliver`, `failTurn` (explicitly settling even if the Discord error notice itself fails to send), and **every** terminal exit path of `recoverTurn` (including deleted trigger message, disallowed message, or exhausted fetch/readmission retries) so the two tables never disagree and no job can wedge on `running`.
- **Polling loop & atomic claim (`Schedule.spaced("15 seconds")`):**
  - Isolated per tick/row so a transient DB or Discord error never stops the poller.
  - Inside one SQLite transaction per due row (`claimScheduledJob(id, expectedNextRunAt, now, nextAfterNow)`):
    - Re-verify `enabled = 1 AND next_run_at = expectedNextRunAt AND next_run_at <= now`.
    - If `last_status = 'running'` (overlap): advance `next_run_at = nextAfterNow` (for `once` jobs, set `enabled = 0, next_run_at = null`) and skip launching so the poller never spams every 15s or leaves an enabled `once` job with no `next_run_at`.
    - Otherwise (using null-safe `last_status IS NULL OR last_status != 'running'`): atomically set `last_status = 'running'`, `last_run_at = now`, `last_error = null`, `active_message_id = null`, and `next_run_at = nextAfterNow` (or `enabled = 0, next_run_at = null` for `once`).
  - **Manual `runNow(id)`:** Verify executor readiness **first** (`503` / error if not ready), then atomically check `last_status IS NULL OR last_status != 'running'` (`409` / busy if running), set `last_status = 'running'`, `last_run_at = now`, `last_error = null`, `active_message_id = null` **without** touching `next_run_at` or `enabled`, fork execution into `SchedulerService`'s supervised `FiberSet`, and return immediately (so calling `schedule_job(action: "run")` from inside a `channel`-mode session never deadlocks waiting on itself!).
- **Turn execution & accurate outcomes:**
  - Have `DiscordRouter` expose an internal outcome-returning helper (`runTurnWithOutcome` returning `"completed" | "failed" | "stopped" | "interrupted" | "rejected" | "skipped" | "undeliverable" | "undelivered"`, fixing `admit()`'s `isShutdown` branch at `router.ts:294` to return `"interrupted"` instead of `"skipped"`, while keeping interactive `runTurn` as `Effect<void>`).
  - Wrap the entire scheduled executor in `Effect.onExit` (from claim through thread creation, trigger send, and turn execution) so any pre-admission failure (`createThread` / `sendMessage` throwing) immediately sets `last_status = 'failed'`, `active_message_id = null`.
  - Target resolution:
    - **`new_thread` (default):** Create a fresh public thread (`⏰ <name> - <MMM D>`) in `job.discordChannelId`, prepare and bind a fresh session (`modelOverride: job.modelOverride`), post `job.prompt` **verbatim** as the trigger message, save `active_message_id = sent.id`, and call `runTurnWithOutcome`.
    - **`channel`:** Post `job.prompt` **verbatim** directly in `job.discordChannelId` (no prepended header; optional `⏰` reaction), save `active_message_id = sent.id`, and call `runTurnWithOutcome`.
  - On settlement:
    - Only when outcome is `"interrupted"` (or the executor fiber is interrupted on shutdown) leave `last_status = 'running'` and `active_message_id` intact so the unfinished `discord_turns` row remains linked for startup recovery.
    - For every other outcome (including `"undelivered"` after `retryDelivery` exhausts retries), `completeTurn` atomically marks `last_status = 'completed'` when outcome is `"completed"`, else `last_status = 'failed'` with `last_error = outcome`, and clears `active_message_id = null`.

### Management Surfaces (`schedule_job` Tool, `/schedule` & `/schedules` HTTP API)

- **Agent tool (`schedulerExtension` in `packages/server/src/watchers/scheduler-extension.ts`):**
  - Tool description in `packages/server/prompts/tools/schedule-job.md` (loaded via `prompts.ts`).
  - `schedule_job`: `{ action: "list" | "add" | "pause" | "resume" | "delete" | "run", id?, name?, prompt?, scheduleKind?, cronExpr?, runAt?, threadMode?, modelOverride? }` scoped to the active owning `GuildText` channel.
- **Discord `/schedule` slash command (`discord/commands.ts`):**
  - `/schedule list` - lists jobs for the current owning channel (ID, schedule, next run, status, prompt preview).
  - `/schedule pause <id>` / `/schedule resume <id>` / `/schedule delete <id>` / `/schedule run <id>` (scoped to the current owning channel; natural-language adding goes through `schedule_job` or `POST /schedules`).
- **Local HTTP API (`SchedulesGroup` on `BeansieApi` in `http.ts`):**
  - `GET /schedules` (optional `?channelId=...`)
  - `POST /schedules` (validates `GuildText` channel, 5-field cron or future `once`, `prompt <= 2000` chars, optional `modelOverride` via `BackendRouter`, computes initial `next_run_at`, returns `201`)
  - `PATCH /schedules/:id` (strictly `{ enabled: boolean }` for pause/resume; resuming recomputes `next_run_at > now` for `cron` and rejects expired `once` jobs with `400`; delete + re-add for schedule edits)
  - `DELETE /schedules/:id`
  - `POST /schedules/:id/run` (triggers immediate non-blocking run preserving `next_run_at`; returns `202` on admission, `409` if already running, `404` if absent, `503` if Discord executor not ready)

---

## 3. Module Layout & Golden Tests for Phase 3

```text
packages/server/prompts/tools/
├── t3-projects.md         # t3_projects tool description
├── t3-start.md            # t3_start tool description
├── t3-send.md             # t3_send tool description
├── t3-show.md             # t3_show tool description
├── t3-stop.md             # t3_stop tool description
└── schedule-job.md        # schedule_job tool description

packages/server/src/
├── t3/
│   ├── client.ts          # T3CodeService (@modelcontextprotocol/sdk StreamableHTTPClientTransport)
│   └── extension.ts       # t3Extension (t3_projects, t3_start, t3_send, t3_show, t3_stop tools)
└── watchers/
    ├── scheduler.ts       # SchedulerService (15s poller, single-table atomic claim, overlap guard, attachExecutor)
    └── scheduler-extension.ts  # schedulerExtension (per-channel schedule_job tool)
```

Phase 3 also touches `config.ts` & `config.example.yaml` (`t3.mcpUrl`, `t3.mcpToken`), `storage/gateway-migrations.ts` & `gateway-db.ts` (`scheduled_jobs`, `findChannelBySession`), `prompts.ts`, `runtime/pi-durable.ts` (install `t3Extension` + `schedulerExtension`), `discord/client.ts` & `discord/transport.ts` (subcommands, `attachExecutor`), `discord/router.ts` (`runTurnWithOutcome`, recovered scheduled-turn finalization), `discord/commands.ts` (`/t3`, `/schedule`), `http.ts` (`SchedulesGroup`), and `index.ts` (acyclic wiring).

### Golden Tests for Phase 3 (per `beansie-tests`)

1. **`t3/t3.test.ts` - `T3CodeService` (MCP Streamable HTTP) & `t3Extension`:**
   - Spins up an in-process mock MCP HTTP server (using `@modelcontextprotocol/sdk`) verifying Bearer auth header, `t3_project_list`, `t3_thread_launch` (`workspaceStrategy` + `clientRequestId` + `scratch` conflict validation), `t3_thread_send`, `t3_thread_read`, `t3_thread_interrupt`, disabled mode when `t3.mcpUrl` is unset, reconnect after server restart, and `/t3 start` public reply vs `/t3 projects` ephemeral reply.
2. **`watchers/scheduler.test.ts` - Cron/once, atomic claim, overlap, recovery & full agent runs:**
   - Verifies 5-field cron (rejecting 6-field and impossible dates like `0 9 31 2 *`), `once` auto-disable, UTC ISO comparison, `runNow` preserving `next_run_at` and checking readiness first, null-safe first-run claims, overlap advancing `next_run_at` (and disabling overlapped `once`), resume recomputing `next_run_at > now`, rejecting `modelOverride` in `channel` mode, rejecting private-thread scheduling before normalization, preserving `running` on `"interrupted"`/`"undelivered"`, and startup reconciliation (including deleted recovered trigger messages).
   - Verifies a due job claims atomically, creates a `new_thread` with verbatim prompt, runs a full `pi-durable` (`faux`) turn, records accurate `completed` vs `failed` outcomes, scopes `schedule_job` to the owning `GuildText` channel, and exercises `GET/POST/PATCH/DELETE /schedules` + `POST /schedules/:id/run`.
