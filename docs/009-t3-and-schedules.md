# `beansie-bot` - T3 Code Delegation & Per-Channel Scheduled Work (Phase 3 Blueprint)

> Companion to [001-project-spec.md](./001-project-spec.md) and [002-implementation-overview.md](./002-implementation-overview.md).  
> Verified against `/Users/gabe/.local/bin/t3`, `effect@4.2.1` (`Cron`, `Schedule`, `effect/process`, `effect/http-api`), `discord.js@14.28.1`, and landed Phase 1 + Phase 2A code on `main` (`b387fcd`).  
> Structured into **Phase 3A (Fire-and-Forget T3 Code Delegation)** and **Phase 3B (Per-Channel Scheduled Work)** so each part can land and be verified independently.

---

## 1. Phase 3A - Fire-and-Forget T3 Code Delegation (`packages/server/src/t3/`)

T3 Code threads are **fire-and-forget** from `beansie-bot`: beansie launches a T3 thread via the local `t3` CLI and replies in Discord with the clickable T3 Code link, branch, and thread ID. Ongoing monitoring, steering, and replies happen directly in the T3 Code app (with on-demand `t3_show` / `t3_send` / `t3_list` tools if you ask beansie to check in). No `t3_threads` table, no background polling watcher, and no Discord thread binding are needed.

### `T3CodeService` (`packages/server/src/t3/client.ts`)

Wraps the local `t3` CLI (`T3_CLI_PATH`, default `~/.local/bin/t3`) via `effect/process` (`ChildProcess.make`, `30 seconds` timeout per command, typed `T3CodeError` with `reason: "binary_not_found" | "command_failed" | "invalid_output" | "timeout"`):

- **Stdin prompt passing:** Always pass prompts via stdin using `-` (`t3 thread start ... <project> -`, `t3 thread send ... <threadId> -`) so long prompts or messages starting with `-` never hit shell limits or flag parsing.
- **Verified subcommands & schemas** (decoding stdout with `effect/schema`, tolerating extra fields added by future `t3` updates):
  - `start(options: { project, message, title?, generateTitle?, worktree?, branch?, provider?, model?, options? })`:
    - Runs `t3 thread start --json [--title ...] [--generate-title] [--worktree ...] [--branch ...] [--provider ... --model ...] [--option k=v ...] <project> -`.
    - Returns `{ threadId, projectId, title, link, branch, worktreePath }`.
  - `send(threadId, message)`:
    - Runs `t3 thread send --json <threadId> -`. Queues a follow-up turn on a T3 thread without interrupting it.
  - `show(threadId, messages = 10)`:
    - Runs `t3 thread show --json --messages <n> <threadId>`.
    - Returns `{ thread: { threadId, title, link, status, latestRunId, activeRunId, branch, worktreePath, pendingRequestCount, updatedAt }, messages: ReadonlyArray<{ role, runId, text }> }`.
  - `list(project)`:
    - Runs `t3 thread list --json --project <project>`.
    - Returns recent thread summaries (`threadId`, `title`, `link`, `status`, `updatedAt`).

### Agent Extension & `/t3` Slash Command

- **`t3Extension` (`packages/server/src/t3/extension.ts`):** Installed in `PiDurableService`'s `createRegistry()` with tool descriptions in `packages/server/prompts/tools/` (`t3-start.md`, `t3-send.md`, `t3-list.md`, `t3-show.md`, loaded via `prompts.ts`):
  - `t3_start` (`replay: "unsafe"`): `{ project, message, title?, worktree?, branch?, provider?, model? }` - launches `T3CodeService.start` and returns `{ threadId, title, branch, link }` so the model shares the clickable T3 link in its Discord reply.
  - `t3_send` (`replay: "unsafe"`): `{ threadId, message }` - sends a follow-up message to an existing T3 thread on demand.
  - `t3_list` (`replay: "safe"`): `{ project }` - lists recent T3 threads for a project.
  - `t3_show` (`replay: "safe"`): `{ threadId, messages? }` - reads current status and recent messages for a T3 thread on demand.
- **`/t3` slash command (`discord/commands.ts`):**
  - `/t3 start project:<path> message:<prompt> [title] [worktree] [branch]` - fires a T3 thread and replies with the title, branch, and clickable T3 link.
  - `/t3 list [project]` - lists recent T3 threads with clickable links (defaults to the channel's `defaultProjectPath` if set).

---

## 2. Phase 3B - Per-Channel Scheduled Work (`packages/server/src/watchers/scheduler.ts`)

### Database Tables (`scheduled_jobs` & `scheduled_job_runs`)

```sql
CREATE TABLE scheduled_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discord_channel_id TEXT NOT NULL,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('cron', 'interval', 'once')),
  cron_expr TEXT,
  interval_ms INTEGER,
  run_at TEXT,
  timezone TEXT NOT NULL DEFAULT 'local',
  thread_mode TEXT NOT NULL DEFAULT 'new_thread'
    CHECK (thread_mode IN ('new_thread', 'dedicated_thread', 'channel')),
  fresh_session INTEGER NOT NULL DEFAULT 0,
  dedicated_thread_id TEXT,
  model_override TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  misfire_policy TEXT NOT NULL DEFAULT 'run_once' CHECK (misfire_policy IN ('run_once', 'skip')),
  next_run_at TEXT,
  last_run_at TEXT,
  last_status TEXT CHECK (last_status IN ('running', 'completed', 'failed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE scheduled_job_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES scheduled_jobs(id) ON DELETE CASCADE,
  session_id TEXT,
  discord_thread_id TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  error TEXT
);

CREATE INDEX scheduled_jobs_due ON scheduled_jobs (next_run_at) WHERE enabled = 1;
CREATE INDEX scheduled_job_runs_active ON scheduled_job_runs (job_id) WHERE status = 'running';
```

### Schedule Validation, Next-Tick & Misfire Semantics

All schedule math uses Effect 4.2's built-in `Cron` (`Cron.parse`, `Cron.next`, `DateTime.zoneMakeLocal()` / `DateTime.zoneFromString(tz)`):

- **`cron`:** Validate `cron_expr` with `Cron.parse`; compute next tick strictly `> after`.
- **`interval`:** Require `interval_ms >= 60_000` (1 minute minimum to prevent runaway loops); `next = after + interval_ms`.
- **`once`:** Require valid ISO timestamp `run_at`; after claiming its single run, set `enabled = 0` and `next_run_at = null`.
- **Misfire handling (when `next_run_at <= now` after downtime):**
  - `run_once` (default): fire **once** now and advance `next_run_at` to the next tick strictly `> now` (never firing a storm of backlogged ticks).
  - `skip`: skip missed ticks and advance `next_run_at` directly to the next tick strictly `> now` (for `once` jobs past `run_at`, mark `enabled = 0`, `next_run_at = null`).

### `SchedulerService` (`packages/server/src/watchers/scheduler.ts`)

1. **Startup reconciliation:** Mark any `scheduled_job_runs` rows left in `status = 'running'` from a prior crash as `failed` (`error = 'interrupted_by_restart'`) and mark their parent `scheduled_jobs.last_status = 'failed'`, so overlap guards never permanently block a job after a crash.
2. **Polling loop:** Scoped background fiber running on `Schedule.spaced("15 seconds")` querying `GatewayDb.listDueScheduledJobs(now)`.
3. **Transactional atomic claim + overlap guard (`GatewayDb.claimScheduledJob`):**
   - Inside one SQLite transaction: verify `enabled = 1` (skipped for explicit `runNow(id)`), verify zero active `scheduled_job_runs` rows (`status = 'running'`) for `job_id`, insert the new `scheduled_job_runs` row (`status = 'running'`), and update `scheduled_jobs.next_run_at` / `last_run_at` / `last_status = 'running'` **before** starting the agent turn.
   - If a previous run of the same job is still running, skip this tick (logging a warning) so overlapping runs never stack up.
4. **Full agent turn execution (supervised `FiberSet`):**
   - Resolve target Discord channel/thread per `job.thread_mode`:
     - **`new_thread` (default):** Create a fresh public thread (`⏰ <name> - <MMM D>`) in `job.discord_channel_id`, bind a new `pi-durable` session (`kind: "scheduled"`, `modelOverride: job.model_override`, inheriting the channel's `default_project_path`).
     - **`dedicated_thread`:** Reuse `job.dedicated_thread_id` (creating and saving it on first run, or recreating if deleted/archived). When `job.fresh_session === 1`, create a fresh `pi-durable` session and rebind `dedicated_thread_id` before running.
     - **`channel`:** Execute directly inside the owning channel's bound session.
   - Post the scheduled run prompt header message in the target channel/thread and execute a full `beansie-bot` turn (with memory, `CodingTools`, `t3_*`, etc.) via `DiscordRouter.runTurn`, so you can jump into the thread afterward for follow-ups or forks.
   - On completion or failure, update `scheduled_job_runs` (`status`, `session_id`, `discord_thread_id`, `finished_at`, `error`) and `scheduled_jobs.last_status`.

### Management Surfaces (`schedule_job` Tool, `/schedule` & `/schedules` HTTP API)

- **Agent tool (`schedulerExtension` in `packages/server/src/watchers/scheduler-extension.ts`):**
  - Tool description in `packages/server/prompts/tools/schedule-job.md` (loaded via `prompts.ts`).
  - `schedule_job`: `{ action: "list" | "add" | "pause" | "resume" | "delete" | "run", id?, name?, prompt?, scheduleKind?, cronExpr?, intervalMs?, runAt?, timezone?, threadMode?, freshSession?, modelOverride?, misfirePolicy? }` scoped to the active Discord channel.
- **Discord `/schedule` slash command (`discord/commands.ts`):**
  - `/schedule list` - lists jobs for the current channel with ID, schedule, next run, status, and prompt preview.
  - `/schedule add name:<str> prompt:<str> schedule:<cron|interval|iso> [thread_mode] [model] [misfire]` - validates and registers a job for the current channel.
  - `/schedule pause <id>` / `/schedule resume <id>` / `/schedule delete <id>` / `/schedule run <id>` (scoped to the current channel).
- **Local HTTP API (`SchedulesGroup` on `BeansieApi` in `http.ts`):**
  - `GET /schedules` (optional `?channelId=...`)
  - `POST /schedules` (validates schedule + optional `modelOverride` via `BackendRouter`, computes initial `next_run_at`, returns `201`)
  - `PATCH /schedules/:id` (edit prompt, schedule, `enabled`, `threadMode`, `modelOverride`, `misfirePolicy`; recomputes `next_run_at` when schedule changes)
  - `DELETE /schedules/:id`
  - `POST /schedules/:id/run` (triggers immediate run; returns `409` if already running, `404` if absent)

---

## 3. Module Layout & Golden Tests for Phase 3

```text
packages/server/prompts/tools/
├── t3-start.md            # t3_start tool description
├── t3-send.md             # t3_send tool description
├── t3-list.md             # t3_list tool description
├── t3-show.md             # t3_show tool description
└── schedule-job.md        # schedule_job tool description

packages/server/src/
├── t3/
│   ├── client.ts          # T3CodeService (local t3 CLI wrapper via effect/process + stdin prompts)
│   └── extension.ts       # t3Extension (t3_start, t3_send, t3_list, t3_show tools)
└── watchers/
    ├── scheduler.ts       # SchedulerService (15s due-job poller, atomic claim, overlap guard, misfire policy)
    └── scheduler-extension.ts  # schedulerExtension (per-channel schedule_job tool)
```

Phase 3 also touches `storage/gateway-migrations.ts` & `gateway-db.ts` (`scheduled_jobs`, `scheduled_job_runs`), `prompts.ts`, `runtime/pi-durable.ts` (install `t3Extension` + `schedulerExtension`), `discord/commands.ts` (`/t3`, `/schedule`), `http.ts` (`SchedulesGroup`), and `index.ts` (acyclic wiring).

### Golden Tests for Phase 3 (per `beansie-tests`)

1. **`t3/t3.test.ts` - `T3CodeService` & `t3Extension`:**
   - Uses a tiny mock `t3` executable to verify stdin prompt passing (`-`), JSON decoding for `start`/`send`/`show`/`list`, timeout/error handling, and `t3_start` / `/t3 start` returning the clickable link and branch cleanly.
2. **`watchers/scheduler.test.ts` - Cron/interval/once, misfire, overlap & full agent runs:**
   - Verifies `Cron.parse`/`Cron.next`, interval minimum validation, `once` auto-disable, `misfire_policy` (`run_once` vs `skip`), startup recovery of crashed `'running'` rows, and overlap guard skipping a tick while a run is active.
   - Verifies a due job claims atomically, creates a `new_thread` (and reuses `dedicated_thread` with `fresh_session`), runs a full `pi-durable` (`faux`) turn in Discord, records `scheduled_job_runs`, and supports `GET/POST/PATCH/DELETE /schedules` + `POST /schedules/:id/run`.
