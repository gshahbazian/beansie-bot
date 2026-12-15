# beansie-bot overview

Beansie is a single-user assistant that runs as a TypeScript and Effect 4.2 server on a Mac mini. You talk to it in a private Discord server. It runs tools under your macOS account, branches conversations at individual messages, and shares a small memory folder across conversations. The pnpm workspace contains the server and two Oxlint plugins.

## How it fits together

- **Discord** receives messages and slash commands over an outbound Gateway WebSocket. It sends replies, edits, and uploads over Discord's HTTPS API. One configured guild and a user allowlist gate access.
- **`pi-durable`** owns conversations, forks, queues, and checkpoints. Discord binds channels and threads to sessions. The loopback HTTP API can also create and operate on sessions directly.
- **`BackendRouter`** selects models from `@earendil-works/pi-ai`, including native API or OAuth providers and local `cli-claude`, `cli-codex`, and `cli-agy` providers. Each CLI turn starts a fresh invocation and receives the conversation from `pi-durable`. All three also get a turn-scoped connection to beansie's local `/mcp` bridge. Agy runs over its ACP server so it can receive that connection.
- **Tools** include local shell and file access, shared memory, and scheduled jobs. T3 Code delegation uses T3's Streamable HTTP MCP server. OpenCode Browse uses a lazily started `browse mcp` process over stdio to drive your logged-in browser. Browse screenshots can be attached to the Discord reply.
- **Scheduled jobs** belong to a Discord text channel. A local-time cron or one-shot timestamp triggers a full turn, either in a fresh public thread or in the channel's active session. Runs execute triggerless in the target chat—posting only non-silent replies—while logging `⏰ <name> · <#channel>` with status reactions to `#alerts` when configured. The scheduler coalesces missed ticks and prevents overlapping runs of the same job.
- **Memory and Dream** share core Markdown files across sessions. The Dream job reads new Discord message records from `message_map`, consolidates them with a model run without tools, which can be a CLI model, commits changes in the memory Git repo, and reports to `#dream-log` when configured. In-process cron defaults to 03:00 local time. `/dream` and the HTTP API also trigger it.
- **Observability** uses daily logs, `/health`, Discord startup, reconnect, schedule change, and Dream alerts, an optional external heartbeat, and optional standard OTLP export.

## Discord

Use a private guild with the bot and your allowlisted account. The bot uses ordinary text channels and public or private threads. Create channels yourself. A typical layout uses these channels.

| Channel      | Use                                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| `#general`   | Day-to-day chat                                                                                        |
| `#research`  | Research and longer discussions                                                                        |
| `#ops`       | Host tasks and recurring work                                                                          |
| `#coding`    | Coding conversations and T3 handoffs                                                                   |
| `#alerts`    | Startup, long reconnects, schedule changes, scheduled run triggers, and Dream failures or overdue runs |
| `#dream-log` | Dream summaries and Git diff stats                                                                     |

Channel names are conventions. Configure the last two by ID.

A text channel gets a root session when needed. To branch, use Discord's **Create Thread** on a recorded message and send a message in the public thread. The thread ID is the starter message ID, which maps to the exact durable entry. Wait for the reply to finish if the starter is still streaming. A thread without a recorded starter gets a fresh session. A fork keeps the model from its checkpoint and progresses independently.

Each text channel gets a persistent working directory on first use. For example, `#weather` starts in `~/.local/share/beansie-bot/channels/weather/`. Use `/status` to see the path. Renaming the channel or running `/new` keeps the same directory. Deleting the channel leaves its files on disk. Threads, forks and scheduled jobs share the current files, even when a conversation branches from an older message. Use `threads/<thread-id>/` for separate scratch work if needed.

Beansie maintains a short `README.md` as the workspace grows. New sessions and forks get the first 4 KiB when present. Existing Discord sessions switch directories on their next turn. If an HTTP prompt or pending work at startup needs a workspace before Discord supplies a channel name, beansie uses `channel-<id>`. If a recorded directory goes missing, restore it or recreate it to start over. Files already in your home directory stay there. Check scheduled prompts and scripts that use relative paths before upgrading.

Each queued Discord message gets its own turn. Replies stream one completed paragraph or code block at a time, with typing and status reactions while a block is being written. Longer replies split at Discord's limit of 2,000 characters, preserving code fences. Replies above 6,000 characters get a preview and a `response.md` attachment. A turn that answers with exactly `NO_REPLY` posts nothing and marks the message with ✅. After a restart, unfinished turns are recovered with at-least-once reply delivery. Missed messages in an existing channel are picked up on its next live message and added as context without triggering turns of their own.

React to one of beansie's replies in the current session to run a turn about it. 🔍 asks for more detail, ✂️ for a shorter version, and 📌 saves its key facts to memory. Any other emoji is a signal the model interprets, often without replying. An answer arrives as a reply to the reacted message. Reaction turns are best effort: they are not recovered after a crash, and reactions made while offline are ignored.

### Slash commands

| Command                                     | Behavior                                                                                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/fork [message_id] [name] [prompt]`        | Branch from the given recorded message or the latest recorded message. Optionally start the branch with a prompt.                                                   |
| `/new [name] [model]`                       | Start a fresh session here. With a name in a text channel, open a fresh public thread.                                                                              |
| `/model [model]`                            | Show the current model and its source, or set an override. Use `default` to clear the override.                                                                     |
| `/stop`                                     | Stop the active turn and withdraw queued messages.                                                                                                                  |
| `/status`                                   | Show the binding, model and its source, working directory, busy state, uptime, and gateway ping.                                                                    |
| `/summarize`                                | Post the fork's takeaway to its source channel or thread and record it in the source session.                                                                       |
| `/dream`                                    | Run memory consolidation now.                                                                                                                                       |
| `/t3 projects`                              | List registered T3 Code projects.                                                                                                                                   |
| `/t3 start message:…`                       | Launch and link a T3 thread. Supply `project` or `scratch:True`. Project autocomplete shows names and paths. Optional fields are `title`, `worktree`, and `branch`. |
| `/schedule list`                            | List jobs for the owning text channel.                                                                                                                              |
| `/schedule pause\|resume\|delete\|run id:…` | Manage a job in the owning channel. Create jobs by asking beansie to use `schedule_job` or by calling `POST /schedules`.                                            |

## Storage

Paths are relative to `dataDir`, which defaults to `~/.local/share/beansie-bot`.

| Path                           | Contents                                                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `pi-durable.db`                | SQLite conversation history, lineage, submissions, and checkpoints.                                             |
| `gateway.db`                   | SQLite application state and Discord history index.                                                             |
| `transcripts/YYYY-MM-DD.jsonl` | Append-only mirror of recorded Discord messages, grouped by UTC day.                                            |
| `logs/YYYY-MM-DD.jsonl`        | Structured server logs by UTC day with 14-day retention.                                                        |
| `channels/`                    | Persistent channel workspaces for documents, scripts and state.                                                 |
| `attachments/`                 | Downloaded Discord attachments.                                                                                 |
| `artifacts/`                   | Full-resolution Browse screenshots.                                                                             |
| `credentials.json`             | File-backed `pi-ai` credential store, written with mode `0600`.                                                 |
| `agy-sessions.log`             | Start time and ID of each Antigravity CLI session, for `scripts/clean-cruft.sh`.                                |
| `last-connected`               | Last Discord connection watermark for outage reporting.                                                         |
| `memory/`                      | Local Git repo with `MEMORY.md`, `projects.md`, `environment.md`, `short-term.md`, and reports in `dream-log/`. |

### `gateway.db` tables

| Table                        | Purpose                                                                                                                            |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `channel_workspaces`         | Stable directory names keyed by Discord text channel ID.                                                                           |
| `channel_sessions`           | Channel and thread bindings, model overrides, fork lineage, and offline catch-up cursor.                                           |
| `message_map`, `message_fts` | Discord message IDs mapped to session and entry IDs, plus message text indexed by FTS5 for `search_history`.                       |
| `discord_turns`              | Turn admission, first Discord reply ID, and completion marker for recovery.                                                        |
| `dream_state`, `dream_runs`  | Dream cursor, schedule overrides, run states, commit SHAs, and overdue alert timing.                                               |
| `scheduled_jobs`             | Saved prompts, timing, latest outcome, and the active Discord trigger message.                                                     |
| `passive_notes`              | Pending T3 launch notes and CLI tool context from failed or stopped turns, carried into the conversation without starting a reply. |

## Local HTTP API

Default address is `http://127.0.0.1:4242`. The server binds only to loopback. The request guard rejects non-loopback `Host` values, any `Origin` header, and `Sec-Fetch-Site: cross-site`. Control routes rely on local access. The MCP route also requires a per-turn token.

| Method and path                                                            | Behavior                                                                                                                                                                 |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /health`                                                              | Uptime, Discord state, database status, unfinished Discord turns, and informational Browse status. Returns `503` if the database fails or configured Discord is unready. |
| `GET /sessions`, `POST /sessions`                                          | List or create durable sessions.                                                                                                                                         |
| `GET /sessions/:id`                                                        | Inspect a session and its messages.                                                                                                                                      |
| `POST /sessions/:id/messages`                                              | Submit a prompt and wait for its result. Accepts an optional `requestId`.                                                                                                |
| `POST /sessions/:id/fork`                                                  | Fork a session at its `entryId`.                                                                                                                                         |
| `PATCH /sessions/:id/model`, `POST /sessions/:id/stop`                     | Change the model or stop a turn.                                                                                                                                         |
| `GET /sessions/:id/events`                                                 | Watch the session over SSE with `hello`, `snapshot`, and `delta` events.                                                                                                 |
| `GET /schedules`, `POST /schedules`                                        | List jobs (optionally by `channelId`) or create a job.                                                                                                                   |
| `PATCH /schedules/:id`, `DELETE /schedules/:id`, `POST /schedules/:id/run` | Pause or resume via `enabled`, delete, or trigger a job.                                                                                                                 |
| `GET /dream`, `PATCH /dream/schedule`, `POST /dream`                       | Inspect Dream, persist a schedule override, or trigger consolidation.                                                                                                    |
| `POST /mcp`                                                                | Stateless Streamable HTTP bridge for Claude, Codex, and Agy turns with an active bearer token.                                                                           |

## Config

Use [`config.example.yaml`](../config.example.yaml) as the reference for keys and environment overrides. The default file is `~/.config/beansie-bot/config.yaml`. Set `CONFIG_PATH` to use another file. Relative config and data paths resolve from the repo root. Unknown keys fail startup.

- Quote Discord snowflakes in YAML. With a bot token, set the guild ID. Set `discord.allowedUserIds` or `ALLOWED_USER_IDS` to your user ID. An empty allowlist admits nobody. Without a bot token, the HTTP API still runs.
- Use `provider/model` IDs. Model precedence is session override, job override where supported, channel config, then global default. Channel config checks channel ID, name, parent ID, then parent name. `models.dream` can be a native or CLI model. Dream, compaction, and `/summarize` run CLI models without tools. Set `dream.schedule` to `null` to disable automatic consolidation if no runtime override is set.
- Set `t3.mcpUrl` from T3 Code's **Use T3 Code in another app (MCP)** command and supply its token if required. Set `browse.command` to use an installed, paired OpenCode Browse setup. `heartbeatUrl` enables the external uptime ping. Standard `OTEL_*` environment variables enable telemetry export.
- Shell tools and CLI subprocesses inherit the server's environment. They run as the same macOS user as the service. Discord tools start in the channel workspace. Standalone HTTP sessions default to the user's home. Tools can still access files outside the workspace.

## Run

Use Node `26.14.0` and `pnpm@12.26.0`. For Discord, enable the Message Content intent and invite the bot with the `bot` and `applications.commands` scopes. Grant it access to the configured channels, including message history, thread creation and replies, reactions, and attachments.

```sh
fnm use
pnpm install
pnpm dev
```

Check health from another shell with `curl http://127.0.0.1:4242/health`. Use `pnpm start` to run without a file watcher.

On the Mac mini, production runs from its own clone of `main` at `~/.beansie-bot`, not from your development checkout. Set up config and model credentials first, then run `setup`. It clones the repo, installs dependencies, builds and signs `~/Applications/Beansie.app`, and installs the user LaunchAgent from that clone. The agent starts the native app, which launches Node and forwards shutdown signals. The installer copies your login shell's `PATH` into the agent, with Node's bin directory first, and passes through `CONFIG_PATH` and `OTEL_*` values when present. Re-run `setup` after changing `PATH` in your dotfiles.

Setup requires the Xcode command line tools and a signing certificate with its private key. The installer selects a single Apple Development identity automatically. If you have more than one, run `security find-identity -v -p codesigning` and use `IDENTITY="<certificate hash>" ./scripts/beansie setup`. Keep the same signing identity across builds. Re-run setup once to migrate an existing installation from direct Node launch. Routine deploys leave the signed launcher alone.

```sh
./scripts/beansie setup
./scripts/beansie deploy                # fast-forward production to origin/main and restart
./scripts/beansie try                   # stop production, run this checkout, restore on Ctrl-C
./scripts/beansie try --copy-data       # same, against a throwaway copy of dataDir
./scripts/beansie status                # launchd state, deployed commit, and /health
./scripts/beansie logs                  # follow the LaunchAgent logs
./scripts/beansie restart               # also start and stop
```

`try` refuses to share the real data directory with a checkout whose `gateway.db` migrations or `pi-durable` version differ from production's, because `main` cannot read a database a newer schema has upgraded. `deploy` refuses to run if the production clone has uncommitted changes. Stop and remove the agent with `./scripts/install-launchd.sh --uninstall`.

The CLI providers leave saved Agy conversations under `~/.gemini/antigravity-cli`. Run `./scripts/clean-cruft.sh` to delete the ones beansie recorded, or add `--dry-run` to preview.

The LaunchAgent starts at GUI login and writes stdout and stderr to `~/Library/Logs/beansie-bot.*.log`. The installer prints the Mac setup checklist for sleep, Full Disk Access, and login after a reboot. Reinstall after changing the Node path.

### Full Disk Access

For protected files such as the Messages database, open System Settings → Privacy & Security → Full Disk Access. Click +, press Command-Shift-G and enter `~/Applications/Beansie.app`. Enable Beansie and run `./scripts/beansie restart`. Leave the shared Node binary off. This grants broad access to the server and potentially the tools it launches. Only grant it if you trust the code and clients that can run commands through Beansie.

To verify the permission without exposing conversations, ask Beansie in Discord to run the following command and report only the exit status. It opens the database read-only and immediately closes it without reading any rows. Exit status 0 means the open succeeded. A command in Terminal or `scripts/beansie try` tests a different launch context.

```sh
node -e 'const fs = require("node:fs"); fs.closeSync(fs.openSync(process.env.HOME + "/Library/Messages/chat.db", "r"))'
```
