# `beansie-bot` - Memory Folder, Tools, `/summarize` & Nightly Dream Design (Phase 2 Blueprint)

> Companion to [001-project-spec.md](./001-project-spec.md) and [005-observability.md](./005-observability.md) (step 3).  
> Verified against `@earendil-works/pi-durable@1.8.0` (`defineExtension`, `defineTool`, `PromptSection`), `effect@4.2.1`, and landed Phase 1 code on `main` (`25d286e`).

---

## 1. Git-Versioned Memory Store (`packages/server/src/memory/store.ts`)

### Folder Layout & Per-File Budgets

All memory files live in `<dataDir>/memory/` as plain, human-editable Markdown tracked in its own local git repository:

```text
<dataDir>/memory/
├── .git/                    # Local git repo (auto-initialized on boot)
├── MEMORY.md                # Core profile: identity, preferences, rules (max 250 lines / 16 KB)
├── projects.md              # Active repos, local paths, conventions (max 250 lines / 16 KB)
├── environment.md           # Machine setup, installed tools, workflows, contacts (max 250 lines / 16 KB)
├── short-term.md            # Rolling working memory (~1-5 days): active focus, open loops (max 150 lines / 8 KB)
└── dream-log/
    └── YYYY-MM-DD.md        # Daily changelog of what each dream run promoted, updated, or pruned
```

- **Per-file & aggregate budgets:** Each long-term file (`MEMORY.md`, `projects.md`, `environment.md`) is capped at `250` lines and `16,384` UTF-8 bytes; `short-term.md` is capped at `150` lines and `8,192` UTF-8 bytes; all 4 core files combined are capped at `24,000` UTF-8 bytes (~6,000 tokens).
- **Boot initialization (`MemoryStore.layer`):**
  - Creates `<dataDir>/memory/` and `<dataDir>/memory/dream-log/` if missing.
  - Seeds any missing core file with a minimal `# <Title>` heading.
  - If `<dataDir>/memory/.git` does not exist, runs `git init`, configures repo-local `user.name = "beansie-bot"` and `user.email = "beansie-bot@local"` (so commits never fail on hosts without global git config), and creates an initial commit.
- **Concurrency, atomicity & coherent snapshots:**
  - All writes and `git` commands inside `<dataDir>/memory/` serialize through a single `Semaphore.make(1)` lock so concurrent `note_short_term` calls and a nightly dream run never race on files or `.git/index.lock`.
  - Every file write writes to `<file>.tmp` and atomically renames into place.
  - Maintain a single coherent in-memory `Ref<MemorySnapshot>` (holding all 4 core files plus their stat/mtime fingerprint) updated atomically under the lock after every write or commit, and refreshed under the lock when manual on-disk edits are detected. Prompt readers read this immutable snapshot so they never observe a torn mix of old and new files mid-rename.
  - Enforce the same per-file line/byte caps and 24,000-byte aggregate cap both on tool/Dream writes and when rendering manually edited files into prompt sections.

---

## 2. Waking-State Prompt Injection & Memory Tools (`packages/server/src/memory/extension.ts`)

Install one `memoryExtension` (`defineExtension({ name: "memory", sections, tools })`) into `PiDurableService`'s `createRegistry()` alongside `createCodingTools()` and `cliExtension`.

### Prompt Sections (`PromptSection`)

Split waking-state memory into **two** `PromptSection`s in fixed order:

1. **`long-term-memory`** - renders `MEMORY.md`, `projects.md`, and `environment.md`.
2. **`short-term-memory`** - renders `short-term.md`.

To ensure both sections see the exact same snapshot within one `renderSections` pass (even though `pi-durable` awaits each renderer separately), pin the fetched `MemorySnapshot` in a `WeakMap<object, MemorySnapshot>` keyed by the render pass's `ChordContext` object so `long-term-memory` reads `Ref<MemorySnapshot>` once and `short-term-memory` reuses that exact pinned snapshot.

Because `long-term-memory` only changes during Dream while `short-term-memory` updates live via `note_short_term`, `pi-durable`'s `planSystemEntries` emits a minimal positional patch for `short-term-memory` alone (preserving stable prefix caching on providers that support multi-system/prefix caching; note that adapters such as Google fold system messages into one leading system prompt, and compaction emits a fresh baseline).

### Agent Tools (`defineTool`)

1. **`note_short_term`** (`replay: "unsafe"`):
   - Parameters: `{ note: string, section?: string }`.
   - Rejects blank/whitespace-only notes. Under the `MemoryStore` semaphore, builds the candidate `short-term.md` with `- [YYYY-MM-DD] <note>` (under `## <section>` if provided).
   - Validates the candidate against **all three** caps (`short-term.md <= 150` lines, `short-term.md <= 8,192` bytes, and total across all 4 core files `<= 24,000` bytes) before atomically writing and publishing the new `MemorySnapshot` (returning a clear tool error telling the model to stay concise or run `/dream` if over budget).
2. **`search_history`** (`replay: "safe"`):
   - Parameters: `{ query: string, channelId?: string, limit?: number }` (default `limit: 10`, max `25`; optional `channelId` is a Discord channel/thread snowflake validated by `DiscordId`, avoiding Discord REST calls or ambiguous name matching).
   - Queries `GatewayDb.searchHistory(query, { discordChannelId: channelId, limit })` backed by SQLite FTS5 (`message_fts`).
   - Returns concise, timestamped snippets (`[YYYY-MM-DD HH:MM] <#channelId> (role): <snippet>`), truncated per hit so large historical messages cannot blow out context.

---

## 3. Bringing Fork Conclusions Back (`/summarize`)

Add `/summarize` to `packages/server/src/discord/commands.ts` (registered alongside Phase 1 guild slash commands):

- **Source channel tracking:** Add a nullable `source_channel_id` (`DiscordId`) column to `channel_sessions` (populated on fork creation with `source.discordChannelId`). In the migration, backfill existing `kind = 'fork'` rows from `message_map` (`SELECT discord_channel_id FROM message_map WHERE session_id = channel_sessions.parent_session_id AND entry_id = channel_sessions.fork_entry_id LIMIT 1`, falling back to `parent_channel_id` only if no `message_map` row matches). This ensures existing and new sibling forks created inside a public thread target the true source thread rather than the containing text channel.
- **Precondition:** Must be invoked inside a thread bound in `channel_sessions` with `kind === "fork"`, `parentSessionId !== null`, and a resolved `destChannelId = binding.sourceChannelId ?? binding.parentChannelId`. Otherwise reply ephemerally that `/summarize` only runs inside forked threads.
- **Branch extraction (compaction-safe):** Add `PiDurableService.getBranchEntries(sessionId, afterEntryId)` using fork-aware `conversation.entries({ minEntryId, order: "ascending" }, ...)` filtered strictly to `entry.id > Number(afterEntryId)` and keeping only `UserEntry` and `AssistantEntry` (excluding synthetic `SystemEntry`, `CompactionEntry`, and `ResetEntry` items). If no branch messages exist after `forkEntryId`, reply ephemerally and stop.
- **Model-only summarization:** Summarize the branch using a side-effect-free native model from `BackendRouter.nativeModels()` via `models.completeSimple` (clean standalone system prompt, `tools: []`, requiring `stopReason === "stop"`, zero tool calls, and non-empty trimmed text - matching `cli-extension.ts`).
- **Parent delivery & passive recording:**
  - Specify `PiDurableService.appendPassiveUserMessage(sessionId, content, { requestId })` (shared with [007-offline-catchup.md](./007-offline-catchup.md)): submits `{ type: "write", requestId, entry: { kind: UserEntry.kind, model: [{ role: "user", content, timestamp }] } }`, awaits `submission.wait(ctx)` (handling queuing behind an active turn cleanly), and returns the committed `entry: EntryId`.
  - Under `ChannelSessions.withLock(destChannelId, ...)`, verify `destBinding = GatewayDb.getChannelSession(destChannelId)` exists and `destBinding.sessionId === binding.parentSessionId` (if `/new` reset `destChannelId` to a different session, reject ephemerally rather than writing into a stale or unrelated session).
  - Commit the passive `UserEntry` into `destBinding.sessionId` **first** via `appendPassiveUserMessage(destBinding.sessionId, "[Summary from forked thread <#" + threadId + ">]: " + summary, { requestId: "summarize:" + binding.sessionId + ":" + lastBranchEntryId })` so the parent conversation durably owns the summary before anything is posted to Discord (and a pre-send retry reuses the same `requestId` without duplicating the entry).
  - Post the formatted takeaway (bounded by `formatReply` / `MAX_MESSAGE_LENGTH`, sending each part sequentially) to `destChannelId` via the already-injected `DiscordTransport.sendMessage` (never depending on `DiscordService`) to obtain `sent.id` and `sent.createdTimestamp`, then record `{ discordMessageId: sent.id, discordChannelId: destChannelId, sessionId: destBinding.sessionId, entryId, role: "user", contentText, createdAt: DateTime.makeUnsafe(sent.createdTimestamp) }` in `Transcripts.append` + `GatewayDb.recordMessage`.
  - Edit the deferred `/summarize` reply confirming delivery to `<#destChannelId>`.

---

## 4. Nightly "Dream" Consolidator (`packages/server/src/memory/dream.ts`)

### Config, Layering & Migration

- **Config (`config.ts`, `config.example.yaml`):**
  - Add optional `discord.dreamLogChannelId: Schema.optional(DiscordId)` with env override `DISCORD_DREAM_LOG_CHANNEL_ID`.
  - Add optional `dream.schedule: Schema.NullOr(Schema.String)` (default `"0 3 * * *"` in local timezone via `DateTime.zoneMakeLocal()`, or `null` to disable; validated at boot with `Cron.parse`).
  - Reuse existing `config.models.dream` (default `"anthropic/claude-opus-5-5"`).
- **Acyclic layering:** `DreamService` has **zero** dependency on `DiscordService` (avoiding a cycle with `DiscordCommands`). Follow Part 4's `AlertSender` callback pattern: `DreamService` accepts a sender callback (wired in `index.ts` / `DiscordService` once Discord is ready) for `#dream-log` reports and `#alerts` notices, while `DiscordCommands` and `BeansieApi` depend on `DreamService`.
- **Audience & privacy boundary:** `beansie-bot` runs in a single-owner private Discord server (`ALLOWED_USER_IDS`), so shared `memory/`, FTS5 `search_history`, and `#dream-log` assume the owner is the sole audience across all channels and threads (any future multi-user or restricted channel support must exclude restricted channels from global memory, FTS, and Dream). Failure notices posted to `#alerts` use fixed, sanitized error categories only (never raw provider error text that could echo transcript content).
- **Database migration (next sequential ID after `main`, i.e., `0004_create_dream_runs` once `007`'s `0003` lands; if Phase 2 lands before `007`, Phase 2 takes `0003` and `007` shifts to `0004`):**
  - `channel_sessions`: add nullable `source_channel_id TEXT`.
  - `dream_state` (singleton row `id = 1`): `enabled_at TEXT NOT NULL`, `last_processed_rowid INTEGER NOT NULL`, `last_overdue_alert_at TEXT`, `schedule_expr TEXT`, `schedule_enabled INTEGER` (nullable runtime overrides for `PATCH /dream/schedule`; when null, falls back to `config.dream.schedule`). Initialized once on first boot (`last_processed_rowid` seeded to `COALESCE((SELECT MIN(rowid) - 1 FROM message_map WHERE created_at >= now - 24h), (SELECT COALESCE(MAX(rowid), 0) FROM message_map))` so no recent row ingested before an older late arrival is ever skipped, and a failed first run retries the exact same cutoff).
  - `dream_runs`: `id` (PK autoincrement), `started_at`, `finished_at`, `base_sha`, `batch_start_rowid`, `batch_end_rowid`, `git_commit_sha`, `summary`, `status` (`'inferring' | 'applying' | 'completed' | 'failed'`), `error_code`.
  - Methods on `GatewayDb`: `getDreamState`, `updateDreamSchedule`, `setDreamOverdueAlertAt`, `startDreamRun`, `markDreamRunApplying`, `completeDreamRunAndAdvanceCursor` (atomic single SQLite transaction), `failDreamRun`, `getLastCompletedDreamRun`, `getActiveDreamRun`, `listMessagesAfterRowid(afterRowid, limit)`.

### Crash Reconciliation on Startup

Before serving prompt reads or allowing a new Dream run, `DreamService` checks `GatewayDb.getActiveDreamRun()` (`status IN ('inferring', 'applying')`):

- **If `run.status === "inferring"`:** Dream never touched any memory files before crashing. Mark `dream_runs` `'failed'` without running `git reset`, preserving any `note_short_term` or manual edits made during inference.
- **If `run.status === "applying"`:** Under the `MemoryStore` semaphore, remove any stale `<dataDir>/memory/.git/index.lock` left by a crashed `git` subprocess before inspecting `git log -1` in `<dataDir>/memory/`:
  - If `HEAD`'s commit message contains `Dream-Run-Id: <run.id>`: the git commit completed before the crash and only SQLite finalization was missed. Remove any stray `.tmp` files, refresh `MemorySnapshot`, and call `completeDreamRunAndAdvanceCursor(run.id, HEAD, run.batchEndRowid)` in one SQLite transaction (preserving `last_processed_rowid` when `batchEndRowid === last_processed_rowid` for zero-message runs).
  - Otherwise: the crash happened mid-apply before committing. Run `git reset --hard <run.baseSha>` and `git clean -fd` (removing both `.tmp` files and any untracked `dream-log/` file from the interrupted apply), refresh `MemorySnapshot`, and mark `dream_runs` `'failed'` (leaving `last_processed_rowid` unchanged so the next run retries cleanly).

### Consolidation Pipeline (`DreamService.runNow()`)

Protected by a single-flight `Semaphore.make(1)` (rejecting concurrent triggers immediately with `DreamAlreadyRunningError` -> HTTP `409` or ephemeral Discord notice):

1. **Gather contiguous batch in ingestion order (`message_map.rowid`):**
   - Read `dream_state.last_processed_rowid` and fetch messages with `rowid > last_processed_rowid` ordered by `rowid ASC` (capturing late-arriving offline/recovered messages without ever skipping or double-processing messages inserted during the run).
   - Accumulate a contiguous prefix of rows up to `MAX_DREAM_INPUT_CHARS = 120_000`. If the very first row alone exceeds `MAX_DREAM_INPUT_CHARS` (e.g., a large recorded assistant reply), truncate that single row's rendered text to `MAX_DREAM_INPUT_CHARS` with a `[truncated]` marker so the prompt stays strictly within budget while still advancing past it.
   - Record `batchStartRowid` and `batchEndRowid`: for non-empty batches, `batchEndRowid` is the highest `rowid` included; for zero-message runs (consolidating pending memory edits or `short-term.md`), set `batchStartRowid = lastProcessedRowid` and `batchEndRowid = lastProcessedRowid` so `last_processed_rowid` is preserved unchanged.
   - Group batch messages by each record's `sessionId` and resolve parent/fork lineage through `PiDurableService.getSession(sessionId)` (`parentSessionId`, `forkEntryId`).
   - **No-op shortcut:** Under the `MemoryStore` semaphore, check whether there are zero new messages **AND** `short-term.md` is empty (heading-only) **AND** `<dataDir>/memory/` has no uncommitted changes (`git status --porcelain === ""`). Only when all three hold, record a clean no-op `completed` run with no git commit and no `#dream-log` spam.
2. **Pre-dream git snapshot & inferring row:**
   - Under the `MemoryStore` semaphore, if `git status --porcelain !== ""`, commit existing manual or `note_short_term` edits (`chore(memory): pre-dream snapshot YYYY-MM-DD`).
   - Capture `baseSha = git rev-parse HEAD` and the exact 4 core file contents to send to the model.
   - Insert the `dream_runs` row (`status = 'inferring'`, `base_sha`, `batch_start_rowid`, `batch_end_rowid`).
3. **Consolidate (`config.models.dream`):**
   - Resolve `config.models.dream` via `BackendRouter`, requiring a native side-effect-free model (fail cleanly with `DreamError(reason: "invalid_dream_model")` if unavailable or CLI-backed).
   - Call `models.completeSimple(...)` with `tools: []` and current memory files + grouped batch transcripts, decoding the JSON response with `onExcessProperty: "error"` and whitespace-rejecting `NonBlankString` (`Schema.String.pipe(Schema.check(Schema.isPattern(/\S/u)))`):
     ```ts
     const DreamOutput = Schema.Struct({
       memoryMd: NonBlankString,
       projectsMd: NonBlankString,
       environmentMd: NonBlankString,
       shortTermMd: NonBlankString,
       changelog: NonBlankString,
       summary: NonBlankString,
     });
     ```
   - Verify `stopReason === "stop"`, zero tool calls, valid `DreamOutput`, per-file line/byte caps, and total core size `<= 24,000` bytes.
4. **Conflict check, atomic write & commit:**
   - Re-acquire the `MemoryStore` semaphore and verify `git rev-parse HEAD === baseSha` AND `git status --porcelain === ""`. If `note_short_term` or a manual edit modified `<dataDir>/memory/` during inference, do **not** overwrite it: fail cleanly (`reason: "memory_changed_during_run"`), mark the run `failed` (leaving `last_processed_rowid` unchanged), or retry once against the fresh snapshot.
   - Transition `dream_runs.status` to `'applying'` (`markDreamRunApplying(runId)`), then atomically write all 4 core files + `dream-log/YYYY-MM-DD.md` (appending a timestamped section if multiple runs occur on the same UTC day).
   - Run `git add -A && git commit -m "chore(memory): dream YYYY-MM-DD" -m "Dream-Run-Id: <runId>"` (skipping commit when tree matches `baseSha`), capture `commitSha = git rev-parse HEAD` and `diffStat = git diff --stat <baseSha>..<commitSha>`, and publish the new `MemorySnapshot`.
   - Call `completeDreamRunAndAdvanceCursor(runId, commitSha, batchEndRowid)` to update `dream_runs` (`status = 'completed'`) and `dream_state.last_processed_rowid` in **one single SQLite transaction**.
5. **Report & `#alerts` integration (`005-observability.md`, step 3):**
   - For `#dream-log`: format the assembled report (summary + commit SHA + diff stat) via `formatReply(...)` and send each returned `ReplyPart` sequentially through the injected sender (best-effort).
   - For `/dream` (single `interaction.editReply`): reserve fixed budget for the commit SHA and truncated `diffStat` footer first, then truncate `summary` into the remaining `MAX_MESSAGE_LENGTH` (`2000`) budget so the reply always fits in one edit without dropping the SHA or diff stat.
   - On failure: mark `dream_runs` `failed` (cursor unchanged), restore `baseSha` + `git clean -fd` only if the run had entered `'applying'`, and post a fixed, sanitized failure notice (`"⚠️ Nightly dream run #<id> failed (<reason>). Check server logs."`) to `discord.alertsChannelId`.
   - **Persistent 36h overdue watchdog:** A scoped background fiber checks every 6 hours using `dream_state.enabled_at`, `getLastCompletedDreamRun()?.finishedAt`, and `dream_state.last_overdue_alert_at` (all persisted in SQLite across restarts). Once age exceeds 36 hours (measured from `finishedAt` after the first success, or `enabled_at` before it) and `last_overdue_alert_at` is null or > 24 hours old, post an overdue warning to `#alerts` and persist `last_overdue_alert_at`.

### In-Process Effect Cron & Triggers

All cron scheduling stays inside Effect (`Cron.parse` + `Schedule.cron` with `DateTime.zoneMakeLocal()`), so Dream runs automatically on day 1 of Phase 2 without an external `launchd` cron plist:

- **In-process cron fiber (`DreamService`):** Runs a scoped `FiberHandle` executing `runNow()` on the active `Cron` schedule (default `0 3 * * *` local time, overridden by `dream_state.schedule_expr` / `schedule_enabled`). Updating the schedule via `PATCH /dream/schedule` persists the override to `dream_state` and cleanly restarts or stops the cron fiber immediately.
- **HTTP API (`http.ts`):**
  - `GET /dream` - returns `{ enabled, schedule, nextRunAt, isRunning, lastRun }` (computing `nextRunAt` via `Cron.next`).
  - `PATCH /dream/schedule` - accepts `{ schedule?: string | null, enabled?: boolean }`, validates cron syntax via `Cron.parse` (`400` on invalid cron), persists to `dream_state`, restarts/stops the Effect cron fiber, and returns the updated status.
  - `POST /dream` - runs `DreamService.runNow()` on demand, returning `200` (`{ runId, status, gitCommitSha, summary, diffStat, hasMore }`), `409` if already running, or `502` on consolidation failure.
- **Discord slash command (`commands.ts`):** `/dream` defers, triggers `DreamService.runNow()`, and replies with a bounded (`<= 2000` chars) summary, commit SHA, and diff stat (or an already-running / sanitized failure notice).

---

## 5. Module Layout & Golden Tests for Phase 2

```text
packages/server/src/memory/
├── store.ts               # MemoryStore (git init, Semaphore(1), atomic writes, coherent MemorySnapshot, caps, crash-safe snapshot/commit)
├── extension.ts           # pi-durable memoryExtension (long-term-memory + short-term-memory PromptSections, note_short_term & search_history tools)
└── dream.ts               # DreamService (single-flight lock, rowid batching, startup reconciliation, schema validation, git commit, overdue watchdog)
```

Phase 2 also touches `config.ts` / `config.example.yaml` (`discord.dreamLogChannelId`), `storage/gateway-migrations.ts` & `gateway-db.ts` (`source_channel_id`, `dream_state`, `dream_runs`, `listMessagesAfterRowid`), `runtime/pi-durable.ts` (install `memoryExtension`, `getBranchEntries`, `appendPassiveUserMessage`), `discord/commands.ts` (`/summarize`, `/dream`), `http.ts` (`POST /dream`), and `index.ts` (acyclic wiring of `MemoryStore`, `DreamService`, and Discord reporting callbacks).

### Golden Tests for Phase 2 (per `beansie-tests`)

1. **`memory/store.test.ts` - Git init, atomic writes, caps & coherent snapshots:**
   - Initializes `<dataDir>/memory/` with a valid git repo and initial commit without relying on global git config.
   - Enforces per-file line/byte caps and the 24,000-byte aggregate cap on both tool/Dream writes and manually edited file renders; preserves pre-dream edits in a separate snapshot commit.
2. **`memory/extension.test.ts` - Prompt sections & tools:**
   - Verifies `long-term-memory` and `short-term-memory` render into a `pi-durable` conversation's system prompt, `note_short_term` enforces all three caps and produces a `short-term-memory`-only `pi-durable` transcript patch, and `search_history` queries `GatewayDb` FTS5 accurately by snowflake `channelId`.
3. **`memory/dream.test.ts` - Rowid batching, crash recovery, conflict safety, `/summarize` & alerts:**
   - Runs `DreamService.runNow()` against seeded `message_map` rows and a `faux` native model: verifies `rowid`-ordered batching (including late-arriving messages with older timestamps and partial batch advancement when exceeding `MAX_DREAM_INPUT_CHARS`), session-lineage grouping across `/new`, strict `DreamOutput` validation (`onExcessProperty: "error"`, whitespace rejection), git commit with `Dream-Run-Id` trailer, bounded `#dream-log` report, and non-empty `short-term.md` still consolidating even with zero new messages.
   - Proves conflict detection when `note_short_term` modifies `short-term.md` mid-inference, startup reconciliation for both pre-commit and post-commit crashes, sanitized `#alerts` failure notices, and persistent 36h overdue + 24h cooldown behavior across restarts.
   - Verifies `/summarize` in a sibling thread forked from a public thread extracts only post-fork `UserEntry`/`AssistantEntry` items, posts to the source thread (`source_channel_id`), awaits the passive `UserEntry` commit before recording `Transcripts` + `message_map`, and rejects if `/new` reset the destination channel.
