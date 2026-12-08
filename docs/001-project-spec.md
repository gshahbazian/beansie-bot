# `beansie-bot` - Project Specification

> **Target Host:** Local Apple Silicon Mac mini (`macOS 27.2.1`, `arm64`)  
> **Service Model:** Local HTTP server running directly on this machine  
> **Primary Interface:** Private Discord Server (outbound Gateway WebSocket - channels, threads, and message-level conversation forking)  
> **Core Engine:** `@earendil-works/pi-durable` (SQLite-backed durable sessions + entry-level forking)  
> **LLM Backends:** Pluggable across APIs, OAuth subscriptions (`@mariozechner/pi-ai`), and local CLIs (`claude`, `codex`, etc.)

---

## 1. Goals & Requirements

1. **Local HTTP server** running directly on this Mac mini with full local execution access.
2. **Private Discord Server interface** organizing conversations by **channel** and **thread**, with first-class **thread forking** off any message in a channel via `pi-durable`.
3. **Outbound Discord Gateway connectivity** using `discord.js` over a persistent WebSocket and HTTPS REST.
4. **Swappable LLM backends** supporting API providers (Anthropic, OpenAI, Gemini, local OpenAI-compatible), OAuth subscriptions, and local CLIs (`claude`, `codex`), switchable per channel, per session (`/model`), and per background job.
5. **Durable disk storage** via SQLite (WAL) and append-only daily JSONL transcripts for crash-safe persistence and recovery.
6. **File-based memory folder** holding a small, human-readable set of Git-versioned Markdown files separating **short-term** and **long-term** memory.
7. **Nightly "dream" job** processing all recent transcripts across channels and threads to consolidate durable knowledge into long-term memory, prune short-term memory, and post a summary to `#dream-log`.
8. **Machine & web automation** via direct `bash` execution and **OpenCode Browse** (`anomalyco/browse` MCP) driving your real logged-in browser profile.
9. **Coding delegation via T3 Code** spinning up T3 Code worktree threads bound 1:1 to Discord threads with bi-directional updates and replies.
10. **Per-channel scheduled work** giving every Discord channel its own list of recurring or one-shot timer jobs with saved prompts that launch full `beansie-bot` agent threads when triggered.

---

## 2. High-Level Architecture

```mermaid
flowchart TB
    User["Gabe (Discord on iPhone / Mac / Web)"] <-->|Discord| DiscordAPI["Private Discord Server<br/>(#general, #ops, #coding, #dream-log + Threads)"]

    subgraph HTTPServer["beansie-bot HTTP Server (127.0.0.1:4242)"]
        API["Local HTTP / SSE API<br/>(/health, /sessions, /fork, /schedules, /dream, /events)"]
        DiscordBot["Discord Gateway Client (discord.js)<br/>(Outbound WSS + HTTPS REST)"]
        PiDurable["pi-durable Runtime Harness<br/>(SQLite checkpoints, multi-session, entry-level fork)"]
        LLMRouter["Pluggable LLM Backend Router<br/>(pi-ai APIs/OAuth + CLI adapters: claude, codex)"]
        Store[("SQLite (WAL) + Daily JSONL<br/>pi-durable state + gateway bindings + schedules + FTS5")]
        Scheduler["Channel Job Scheduler<br/>(cron / interval / once -> spawns full agent thread)"]
        T3Watcher["T3 Thread Watcher<br/>(streams updates/questions into bound Discord threads)"]
    end

    subgraph Memory["Memory Folder (Git-versioned Markdown)"]
        ShortTerm["short-term.md"]
        LongTerm["MEMORY.md<br/>projects.md<br/>environment.md"]
    end

    subgraph Nightly["Nightly Dream Job (launchd -> POST /dream @ 03:00)"]
        Dream["Dream Consolidator<br/>(read transcripts -> update long-term -> prune short-term -> git commit -> post #dream-log)"]
    end

    subgraph Tools["Execution, Browser & Coding Tools"]
        Bash["Direct Bash (zsh)<br/>(files, git, scripts, shortcuts, CLIs)"]
        Browse["OpenCode Browse MCP (anomalyco/browse)<br/>(stdio -> 127.0.0.1:19988 -> Real Browser Extension)"]
        T3["T3 Code Integration<br/>(local t3 CLI + optional T3 MCP)"]
    end

    DiscordBot <-->|Outbound WSS + HTTPS REST| DiscordAPI
    DiscordBot <--> PiDurable
    API <--> PiDurable
    PiDurable <--> LLMRouter
    PiDurable <--> Store
    PiDurable <--> Memory
    PiDurable --> Bash
    PiDurable --> Browse
    PiDurable <--> T3
    T3Watcher <--> T3
    T3Watcher --> DiscordBot
    Scheduler <--> Store
    Scheduler --> PiDurable
    Scheduler --> DiscordBot
    Store --> Dream
    Dream <--> Memory
    Dream --> DiscordBot
```

---

## 3. Host Service & Permissions

`beansie-bot` runs directly on this Mac mini as a local HTTP server managed by a user `LaunchAgent` (`~/Library/LaunchAgents/com.beansie-bot.server.plist`):

| Capability                                                        | Setup                                                                                                                                                                           |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Direct Bash & Shell Execution**                                 | Spawns `/bin/zsh` directly (`child_process.spawn`) for files, git, scripts, Apple Shortcuts (`shortcuts run`), and local CLIs.                                                  |
| **Protected Folders (`~/Desktop`, `~/Documents`, `~/Library/*`)** | Grant **Full Disk Access** to the local runtime binary (`node`/`bun`) in _System Settings → Privacy & Security → Full Disk Access_.                                             |
| **Real Browser Automation**                                       | **OpenCode Browse** (`anomalyco/browse`): Rust MCP binary + local relay (`127.0.0.1:19988`) + Chromium Manifest V3 extension using Chrome's native `chrome.debugger` API (CDP). |
| **24/7 Availability**                                             | `sudo pmset -a sleep 0 displaysleep 0 disksleep 0 autorestart 1` keeps the Mac mini awake and auto-restarting after power loss.                                                 |

---

## 4. Discord Connectivity & `pi-durable` Conversation Forking

### 4.1 Discord Transport

- `discord.js` maintains an outbound persistent WebSocket connection (`wss://gateway.discord.gg`) from the Mac mini to Discord.
- Discord pushes real-time events (`messageCreate`, `threadCreate`, `interactionCreate`, reactions) over that socket, and `beansie-bot` sends replies, edits, and file/screenshot uploads via outbound HTTPS REST (`discord.com/api/v10/...`).
- Required Gateway Intents: `Guilds`, `GuildMessages`, `MessageContent`, `GuildMessageReactions`.
- **Access Control:** Every gateway event is checked against an explicit `ALLOWED_USER_IDS` allowlist (your Discord user snowflake) before reaching `pi-durable`.

### 4.2 Private Discord Server Layout

```text
beansie-bot (Private Discord Server - only you + beansie-bot)
├── GENERAL
│   ├── #general          # Main daily assistant stream
│   ├── #research         # Deep dives, reading, brainstorming
│   └── #ops              # Machine tasks, automations
├── CODING
│   ├── #coding           # T3 Code orchestration hub (1 thread per coding task)
│   └── #proj-<name>      # Per-repo channels with default project path & model
└── SYSTEM
    ├── #alerts           # Restarts, dropped connections, missed dream jobs
    ├── #dream-log        # Nightly dream job summaries + memory git diffs
    └── #audit            # Concise feed of shell/browser tool executions
```

### 4.3 `pi-durable` Channels & Message-Level Thread Forking

Built directly on **`@earendil-works/pi-durable`** with its SQLite storage backend:

1. **Channel = Root Durable Session:**
   - Every text channel maps to a live `pi-durable` session in SQLite.
   - Every user prompt and bot reply commits an entry with a durable `entryId`, persisted as:
     ```text
     discord_message_id  ──▶  (session_id, entry_id)
     ```
2. **Forking Off Any Message (Native Discord Flow):**
   - Right-click any message in a channel → **"Create Thread"** (or run `/fork`) and send your message inside the thread.
   - When `beansie-bot` receives the first message in an unbound Discord thread:
     1. Reads the thread's starter message ID (`thread.id` / `thread.fetchStarterMessage()`).
     2. Looks up `starterMessageId` → `(parentSessionId, forkEntryId)` in SQLite.
     3. Invokes **`pi-durable`'s fork** at that exact `entryId` to create a new durable session seeded with the full conversation history up to that message.
     4. Binds `discord_thread_id → newSessionId`, reacts with 🌿, and continues on the forked branch independently of the parent channel.
   - Multiple forked threads can run in parallel off different messages in the same channel.
3. **Clean Threads (`/new`):**
   - Creating a standalone thread or running `/new` starts a fresh root `pi-durable` session inheriting the shared `memory/` folder and channel config.
4. **Bringing Conclusions Back (`/summarize`):**
   - Running `/summarize` inside a forked thread posts a concise takeaway back into the parent channel and records a compact summary note in the parent session.
5. **Discord UX:**
   - **Throttled Streaming:** Buffers streamed tokens and calls `message.edit()` every **750-1000 ms** to stay within Discord rate limits.
   - **Splitting & Attachments:** Splits replies over 2,000 chars cleanly across code fences and paragraphs; uploads large logs/diffs (>6,000 chars) as `.md`/`.txt` attachments; attaches browser screenshots inline.
   - **Live Status:** Typing indicator + reactions (`👀` received → `⚙️` running tools → `✅` done / `❌` error).
   - **Slash Commands:** `/fork`, `/new`, `/model`, `/stop`, `/t3`, `/schedule`, `/summarize`, `/dream`, `/status`.

---

## 5. Pluggable LLM Backends (APIs, OAuth & Local CLIs)

`beansie-bot` supports switching LLM backends globally, per channel, per background job (`dream`), and live mid-thread via `/model`:

### Tier A - Native `@mariozechner/pi-ai` Providers

Used directly by `@earendil-works/pi-durable`, normalizing wire protocols across:

- **Anthropic** (API key or Claude Pro/Max OAuth)
- **OpenAI** (API key or ChatGPT/Codex OAuth)
- **Google Gemini** (API key / Vertex / OAuth)
- **OpenRouter & Custom OpenAI-compatible endpoints** (Ollama, MLX, vLLM, proxies)
- **Mid-session switching:** Automatically translates provider-specific reasoning/thinking blocks when switching between Anthropic, OpenAI, and Gemini mid-thread.

### Tier B - Local CLI Adapters (`claude`, `codex`, etc.)

A thin `CliBackendAdapter` exposes local CLIs installed on this machine (`/Users/gabe/.local/bin/claude`, `/Users/gabe/.local/bin/codex`) behind the same streaming turn interface:

- **Claude CLI:** `claude -p --output-format stream-json --verbose ...`
- **Codex CLI:** `codex exec --json ...`

### Example Provider Config (`config.yaml`)

```yaml
models:
  default: "anthropic/claude-sonnet-4-5"
  dream: "anthropic/claude-opus-4-5" # or "cli/claude" / "google/gemini-2.5-pro"
  channels:
    research: "google/gemini-2.5-pro"
    ops: "anthropic/claude-sonnet-4-5"
    coding: "openai/gpt-5"
```

---

## 6. Durable Storage & Local HTTP API

All storage paths are configurable via env/config.

### 6.1 Storage Layout

```text
<DATA_DIR>/
├── pi-durable.db            # pi-durable SQLite DB (WAL): sessions, entries, forks, tool checkpoints
├── gateway.db               # App SQLite DB (WAL): discord bindings, FTS5 search, t3_threads, dream_runs
├── transcripts/
│   └── 2026-12-06.jsonl     # Append-only daily JSONL mirror across all channels & threads
├── logs/                    # Daily JSONL server logs, kept for 14 days
├── attachments/             # Cached inbound/outbound images, PDFs, audio
├── artifacts/               # Screenshots, large command outputs, diffs
└── memory/                  # Git-versioned short-term & long-term Markdown files
```

### 6.2 `gateway.db` Tables

- **`channel_sessions`**: `discord_channel_id` (PK), `session_id`, `parent_channel_id`, `parent_session_id`, `fork_entry_id`, `kind` (`channel` | `fork` | `fresh` | `scheduled` | `t3_code`), `model_override`, `default_project_path`, `created_at`.
- **`message_map`**: `discord_message_id` (PK), `discord_channel_id`, `session_id`, `entry_id`, `role`, `content_text`, `created_at` - indexed by **`message_fts` (FTS5)** for cross-channel history search.
- **`scheduled_jobs`**: `id` (PK), `discord_channel_id`, `name`, `prompt`, `schedule_kind` (`cron` | `interval` | `once`), `cron_expr`, `interval_ms`, `run_at`, `timezone`, `thread_mode` (`new_thread` | `dedicated_thread` | `channel`), `fresh_session` (bool), `dedicated_thread_id`, `model_override`, `enabled` (bool), `misfire_policy` (`run_once` | `skip`), `next_run_at`, `last_run_at`, `last_status`, `created_at`, `updated_at`.
- **`scheduled_job_runs`**: `id` (PK), `job_id`, `session_id`, `discord_thread_id`, `started_at`, `finished_at`, `status` (`running` | `completed` | `failed`), `error`.
- **`t3_threads`**: `t3_thread_id` (PK), `discord_thread_id` (UNIQUE), `project_path`, `title`, `branch`, `link`, `status` (`running` | `waiting` | `completed` | `failed`), `last_seen_message_id`, `created_at`, `updated_at`.
- **`tool_audit`**: `id`, `session_id`, `discord_channel_id`, `tool_name`, `args_json`, `result_summary`, `artifact_path`, `duration_ms`, `ok`, `created_at`.
- **`dream_runs`**: `id`, `started_at`, `finished_at`, `watermark_timestamp`, `git_commit_sha`, `summary`, `status`.

### 6.3 Local HTTP Endpoints (`127.0.0.1:4242`)

- `GET /health` - server uptime, Discord gateway connection, OpenCode Browse relay status, active sessions, scheduled jobs & T3 threads.
- `GET /sessions` / `GET /sessions/:id` - inspect sessions, active model, and fork trees.
- `POST /sessions/:id/messages` - send a prompt programmatically (from `curl`, Raycast, Apple Shortcuts, cron).
- `POST /sessions/:id/fork` - fork a session at an `entryId` via API.
- `GET /sessions/:id/events` - SSE event stream (`hello → snapshot → deltas`) for live local observation.
- `GET /schedules` / `POST /schedules` / `PATCH /schedules/:id` / `DELETE /schedules/:id` / `POST /schedules/:id/run` - manage and trigger per-channel scheduled jobs.
- `POST /dream` - run the memory consolidation job on demand (also triggered by `launchd` at 03:00).

---

## 7. Memory Folder & Nightly "Dream" Job

### 7.1 Folder Layout (`memory/`)

```text
memory/
├── .git/                    # Auto-committed before/after every dream run
├── MEMORY.md                # Core long-term profile: identity, preferences, rules (~250 lines max)
├── projects.md              # Active repos, local paths, T3 Code project mappings, conventions
├── environment.md           # Machine setup, installed tools, accounts, people/contacts, workflows
├── short-term.md            # Rolling working memory (last ~1-5 days): active focus, open loops
└── dream-log/
    └── 2026-12-06.md        # Brief changelog of what each dream run promoted, updated, or pruned
```

### 7.2 Waking-State Memory Behavior

1. **Shared context across every channel & thread:** All 4 core files load at the top of the system prompt (budget capped at **~6,000 tokens**), keeping stable long-term prefixes warm for prompt caching.
2. **Live short-term notes:** During chat, `beansie-bot` uses a `note_short_term` tool to record open loops and active context in `short-term.md`.
3. **Cross-channel recall:** `beansie-bot` uses `search_history(query, channel?)` backed by SQLite FTS5 to recall older details across all channels and forked threads.

### 7.3 Nightly "Dream" Pipeline (03:00 Local via `launchd` → `POST /dream`)

1. **Gather:** Query all messages and turns across every Discord channel and thread since `dream_runs.watermark_timestamp`, grouped by channel and fork tree.
2. **Snapshot:** Ensure `memory/` has a clean git commit before edits.
3. **Consolidate (configured `dream` model - API or CLI):**
   - Provide current `memory/*.md` and the day's grouped transcripts.
   - **Promote** durable facts, preferences, explicit corrections, and project knowledge into the appropriate long-term file.
   - **Resolve contradictions** in place by updating outdated facts.
   - **Deduplicate & enforce line/byte caps** so every memory file stays concise.
   - **Prune `short-term.md`** to retain only active open loops and recent context.
4. **Validate, Commit & Post:**
   - Validate non-empty Markdown within size limits and write atomically.
   - Write `dream-log/YYYY-MM-DD.md`, run `git commit` inside `memory/`, and update `dream_runs`.
   - Post a concise summary and `git diff --stat` into **`#dream-log`** on Discord.

---

## 8. Machine Execution, OpenCode Browse & T3 Code

### 8.1 Core Tool Stack

| Layer                           | Tool                                                                | Purpose                                                                                          |
| ------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **1. Direct Bash & Local CLIs** | `bash` (zsh), file read/write, `shortcuts run`, `gh`, local scripts | Files, git, scripts, local services, Apple Shortcuts.                                            |
| **2. Real Browser Automation**  | **OpenCode Browse** (`anomalyco/browse` via MCP `stdio`)            | Web automation using your real logged-in browser profile (cookies, active sessions, extensions). |

#### OpenCode Browse (`opencode.ai/browse`) Integration

- **Architecture:** `beansie-bot` connects via MCP (`stdio`) to the native Rust `browse` binary, which talks over localhost (`127.0.0.1:19988`, pairing-key authenticated) to the Chromium Manifest V3 extension (Chrome, Brave, Arc, Edge; Firefox via WebDriver BiDi) via `chrome.debugger` (CDP).
- **Install:**
  ```bash
  curl -fsSL https://opencode.ai/browse/install | bash
  # or: bun add -g @opencode/browse && browse install
  ```
- **Capabilities:**
  - Uses your active logged-in sessions, cookies, and extensions.
  - Organizes agent tabs inside a collapsed background **"Agents"** tab group.
  - Supports **human handoffs** for logins, 2FA, and payments - pausing until you click _Continue_ while `beansie-bot` pings you in Discord.
  - Captures full-page screenshots, tab recordings, and HAR network exports for inline Discord upload.

### 8.2 Coding Delegation via T3 Code (Bound 1:1 to Discord Threads)

Backed by the local `/Users/gabe/.local/bin/t3` CLI:

- `t3 thread start <project> <message> --title ... --worktree <base> --branch <name> --provider ... --model ... --json`
- `t3 thread send <thread-id> <message> --json`
- `t3 thread show <thread-id> --messages 10 --json`
- `t3 thread list --project <path> --json`

Optionally paired with T3 Code's native HTTP MCP endpoint (`Cmd+K` → _Use T3 Code in another app (MCP)_) for `t3_project_list`, `scratch: true` threads, and `t3_thread_interrupt`.

**Discord ↔ T3 Code Flow:**

1. Ask in `#coding` (or any channel): _"spin up a t3 thread on `my-app` to fix the OAuth refresh bug"_.
2. `beansie-bot` launches `t3 thread start ... --worktree main --json` asynchronously and creates a dedicated Discord thread (e.g., `🔧 Fix OAuth refresh bug`) bound 1:1 to `t3_thread_id`.
3. The background **T3 Thread Watcher** polls active threads every ~15-20s (`t3 thread show --json`). When a thread completes, fails, or pauses in `waiting` (asking a question or requesting approval), the watcher posts the update into that Discord thread and pings you.
4. Replying in that Discord thread forwards directly to `t3 thread send <t3_thread_id>`.

---

## 9. Per-Channel Scheduled Work

Every Discord channel maintains its own list of scheduled jobs in `gateway.db`, allowing each channel (e.g., `#ops`, `#research`, `#coding`, `#proj-foo`) to run recurring or one-shot background workflows automatically on a timer.

### 9.1 Job Model & Execution

- **Schedule Types:** Standard 5-field cron expressions (e.g., `0 8 * * 1-5` in local timezone), fixed intervals (e.g., every 4 hours), or one-shot timestamps (`run_at`).
- **Saved Prompt & Context:** Each job stores a reusable prompt and optional `model_override` (defaulting to its channel's configured model and `default_project_path`).
- **Thread Behavior (`thread_mode`):**
  - `new_thread` _(default)_: Creates a fresh Discord thread inside the owning channel per run (e.g., `⏰ Daily PR triage - Dec 7`) bound to a new `pi-durable` session.
  - `dedicated_thread`: Reuses one persistent Discord thread for that job, with optional `fresh_session: true` to start a clean LLM context per run while keeping outputs in one thread.
  - `channel`: Posts and executes directly inside the channel's main `pi-durable` session.
- **Full Agent Run & Interactive Follow-Up:** When a timer fires, the in-process scheduler claims the run atomically in SQLite, computes the next `next_run_at`, opens/resolves the Discord thread, and executes a **full `beansie-bot` agent turn** with access to `memory/`, `bash`, OpenCode Browse, and T3 Code delegation. Because the thread is bound to a real `pi-durable` session, you can jump into the thread afterward to ask follow-ups, steer, or fork further.
- **Durability & Concurrency:** All schedules and `next_run_at` watermarks live in SQLite so restarts preserve every timer. Overlap guards ensure a slow run finishes before the same job triggers again, and `misfire_policy` (`run_once` or `skip`) governs behavior if the machine was offline across a scheduled tick.

### 9.2 Managing Scheduled Work

- **Conversational Tool (`schedule_job`):** Ask `beansie-bot` directly in any channel (e.g., _"Every weekday at 8am, check my open GitHub PRs and summarize CI failures"_) - `beansie-bot` creates, lists, edits, pauses, deletes, or runs jobs scoped to that channel.
- **Discord Slash Commands:**
  - `/schedule list` - show all scheduled jobs for the current channel (schedule, next run, status, prompt preview)
  - `/schedule add` - register a new job for the current channel
  - `/schedule pause <id>` / `/schedule resume <id>` / `/schedule delete <id>`
  - `/schedule run <id>` - execute a job immediately on demand
- **HTTP API:** `GET/POST /schedules`, `PATCH/DELETE /schedules/:id`, `POST /schedules/:id/run`.

---

## 10. Proposed Module Layout

```text
beansie-bot/
├── package.json
├── tsconfig.json
├── config.example.yaml            # Discord guild/allowlist, model backends, channel defaults, dream schedule
├── src/
│   ├── index.ts                   # Boots beansie-bot HTTP server, pi-durable harness, Discord gateway, scheduler, T3 watcher
│   ├── config.ts                  # Typed config + env/Keychain secrets
│   ├── server/
│   │   ├── http.ts                # Local HTTP + SSE control API (127.0.0.1:4242)
│   │   └── routes.ts              # /health, /sessions, /fork, /schedules, /dream
│   ├── discord/
│   │   ├── client.ts              # discord.js outbound Gateway WS, allowlist guard, slash commands
│   │   ├── router.ts              # Channels & threads -> pi-durable sessions; native message-level forking
│   │   ├── streamer.ts            # Throttled message.edit() (~800ms), 2k split, reactions, attachments
│   │   └── commands.ts            # /fork, /new, /model, /stop, /t3, /schedule, /summarize, /dream, /status
│   ├── runtime/
│   │   ├── harness.ts             # @earendil-works/pi-durable init, SQLite storage, fork helpers
│   │   ├── backends.ts            # Pluggable LLM router: pi-ai (APIs/OAuth) + CLI adapters (claude/codex)
│   │   ├── prompt.ts              # System prompt builder (persona + memory/* + channel context)
│   │   └── tools/
│   │       ├── bash.ts            # Direct zsh execution with timeout + audit log
│   │       ├── browse-mcp.ts      # MCP client bridge to OpenCode Browse (`browse` stdio -> real browser)
│   │       ├── memory.ts          # note_short_term + SQLite FTS5 search_history
│   │       ├── schedule.ts        # Per-channel scheduled_jobs CRUD + run_now tool
│   │       └── t3-code.ts         # t3 CLI (+ optional T3 MCP) thread launcher & controller
│   ├── storage/
│   │   ├── gateway-db.ts          # SQLite WAL: channel_sessions, message_map, message_fts, scheduled_jobs, t3_threads, dream_runs
│   │   └── transcripts.ts         # Append-only daily JSONL mirror
│   ├── memory/
│   │   ├── loader.ts              # Loads memory/*.md with strict token/byte budgets
│   │   └── dream.ts               # Nightly consolidation pipeline + git commit + #dream-log report
│   └── watchers/
│       ├── scheduler.ts           # Durable per-channel timer loop -> launches full beansie-bot agent threads
│       └── t3-watcher.ts          # Polls active T3 Code threads -> streams updates to bound Discord threads
└── launchd/
    ├── com.beansie-bot.server.plist  # User LaunchAgent for the beansie-bot HTTP server
    └── com.beansie-bot.dream.plist   # 03:00 daily trigger -> POST http://127.0.0.1:4242/dream
```

---

## 11. Phased Implementation Plan

- **Phase 1 - HTTP Server + `pi-durable` + Discord Thread Forking:**
  - Install & verify `@earendil-works/pi-durable` SQLite storage, `fork`, and `@mariozechner/pi-ai` provider switching.
  - Build local HTTP server (`127.0.0.1:4242`), `discord.js` outbound Gateway client, and `gateway.db`.
  - Implement native Discord thread forking (create thread on any message → forks `pi-durable` at that `entryId`), `/fork`, `/new`, `/model`, `/stop`, throttled streaming edits, and crash-recovery verification.
  - Add log files, `#alerts` connection notices, a real `/health`, and optional OTel export ([005-observability.md](./005-observability.md)).
- **Phase 2 - Pluggable CLI Backends + Memory & Nightly Dream Job:**
  - Add CLI backend adapters (`claude`, `codex`) alongside `pi-ai` API/OAuth providers.
  - Initialize Git-backed `memory/` folder, prompt loader, `note_short_term`, and `search_history` (FTS5).
  - Build `dream.ts`, `POST /dream`, `/dream` slash command, `launchd` 03:00 trigger, `#dream-log` reporting, and an `#alerts` notice when a run fails or is overdue.
- **Phase 3 - T3 Code 1:1 Discord Thread Integration & Per-Channel Scheduled Work:**
  - Build `t3-code.ts` and `t3-watcher.ts` binding spawned T3 Code worktree threads 1:1 to Discord threads with bi-directional replies.
  - Build `scheduler.ts`, `schedule.ts` agent tool, `/schedule` slash commands, and `/schedules` HTTP endpoints so any Discord channel can run recurring or one-shot full agent threads on a timer.
- **Phase 4 - Direct Bash + OpenCode Browse Integration:**
  - Wire up direct `bash` execution with audit logging and attach **OpenCode Browse** (`anomalyco/browse`) as a `stdio` MCP server (with inline Discord screenshot uploads and 2FA/login handoff notifications).
  - Add `launchd` plists (HTTP server + 03:00 dream trigger) and the outside uptime ping.
