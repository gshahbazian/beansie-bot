# `beansie-bot` - Discord Service & Thread Forking Design (Part 3 Blueprint)

> Verified directly against `discord.js@14.28.1`, `effect@4.2.1`, `@earendil-works/pi-durable@1.8.0`, Part 1 storage/config code on `main`, and the Part 2 `PiDurableService` / `BackendRouter` code on `gabe/pi-durable-cli-providers` (`cb09a0f`). Part 3 builds on those services and never calls the raw `pi-durable` API from `discord/`.

---

## 1. Client Lifecycle, Intents & Access Control (`packages/server/src/discord/client.ts` & `access.ts`)

### Scoped Effect 4.2 Service (`DiscordService`)

`DiscordService` is a `Context.Service` provided via `Layer.effect` + `Effect.acquireRelease` (matching Part 1 and Part 2 conventions):

- **Configuration modes:**
  - If `AppConfig.discord.botToken` is `undefined`: start cleanly in `{ status: "disabled" }` mode (no network calls, log `"Discord disabled: DISCORD_BOT_TOKEN not configured"`), keeping the local HTTP API and tests runnable without Discord credentials.
  - If `AppConfig.discord.botToken` is set and `AppConfig.discord.guildId` is `undefined`: fail fast at startup with `DiscordConfigError` (single-server private bot requires `guildId` for guild scoping and instant guild slash command registration).
  - If `AppConfig.discord.allowedUserIds` is empty when `botToken` is set: log a prominent startup warning and stay **fail-closed** (every message and interaction is rejected; an empty allowlist never means "allow all").
- **Gateway client & intents (`discord.js@14.28.1`):**
  - Required intents: `GatewayIntentBits.Guilds`, `GatewayIntentBits.GuildMessages`, `GatewayIntentBits.MessageContent`, `GatewayIntentBits.GuildMessageReactions`.
  - Listen to `Events.ClientReady` (not the deprecated `"ready"` event), `Events.MessageCreate`, `Events.InteractionCreate`, and `Events.Error`. Log `Events.ShardDisconnect`, `Events.ShardReconnecting`, `Events.ShardReady`, and `Events.ShardResume`.
  - Bridge Discord event callbacks into a scoped `FiberSet` (`FiberSet.make()` + `FiberSet.run`) using the Effect runtime captured during layer acquisition so every handler runs as a supervised Effect fiber with structured logging, typed errors, and automatic interruption on shutdown. Part 3 also adds log files and tags each turn's logs with its message, channel, and session IDs ([005-observability.md](./005-observability.md), step 1).
  - On `Events.ClientReady`: register Phase 1 guild slash commands via `REST` + `Routes.applicationGuildCommands(applicationId, guildId)` for instant propagation in the private server, and recover unfinished turns (section 2) in a separate fiber, so slow or failed registration never delays recovery. `ClientReady` fires once per process, so reconnects never repeat recovery.
  - Finalizer (`acquireRelease` release): removes listeners, waits for scoped handler fiber interruption, and calls `client.destroy()`.
- **Public service surface (`DiscordService`):**
  - `getHealth()`: returns `{ status: "disabled" | "connecting" | "ready" | "disconnected", guildId?: string, botUserId?: string, pingMs?: number }` (wired into `GET /health` in Part 4). Derive `status` from the live shard status (`client.ws.shards.first()?.status`) on each call instead of tracking events: `ClientReady` does not fire again after a reconnect that re-identifies.
  - `sendChannelMessage(channelId, payload)` and `createThread(channelId, options)` (reused by Phase 2 `#dream-log` reporting and Phase 3 `SchedulerService` / `T3WatcherService`).

### Fail-Closed Access Control Gate (`access.ts`)

Every inbound event passes a pure gate before touching `GatewayDb`, `Transcripts`, or `PiDurableService`:

- **`MessageCreate` gate:**
  1. Reject bot authors (`message.author.bot === true`) and webhook messages (`message.webhookId !== null`).
  2. Accept only `MessageType.Default` and `MessageType.Reply`. This explicitly ignores Discord system messages such as `MessageType.ThreadCreated` (which Discord posts into the parent channel whenever a user clicks "Create Thread" on a message).
  3. Require `message.guildId === config.discord.guildId` (drops DMs and any other guild).
  4. Require `allowedUserIds.has(message.author.id)` (strict `Set<string>` check; drops silently when absent).
  5. Ignore completely empty messages (blank trimmed content **and** zero attachments).
- **`InteractionCreate` gate:**
  1. Require `interaction.guildId === config.discord.guildId`.
  2. For `ChatInputCommandInteraction` and `AutocompleteInteraction`, require `allowedUserIds.has(interaction.user.id)`:
     - Unauthorized slash command: reply `{ content: "Not authorized.", flags: MessageFlags.Ephemeral }` (never deprecated `ephemeral: true`).
     - Unauthorized autocomplete: respond `[]`.

---

## 2. Channel & Thread Session Routing + Native Message-Level Forking (`router.ts`)

### Part 2 Service Changes

`PiDurableService` already takes and returns string session and entry IDs, matching `GatewayDb` and `Transcripts`. It already sets `afterFailedRun: "continue"`, so messages queued behind a failed run still get answered. Part 3 makes one change:

- Split the setup inside `sendMessage` into a scoped `startTurn(sessionId, input, { requestId })`, which returns the `TurnEvent` stream once `pi-durable` has durably admitted the input. `sendMessage` becomes `Stream.unwrap(startTurn(...))`.
- Pass `requestId` through to `conversation.submit`. `pi-durable` returns the existing submission for a repeated `requestId` in the same conversation, so replaying a turn attaches to it instead of running it twice.
- When the submission is already settled, emit `Accepted` and `Completed` (or fail) directly from its record and answer entry. The watch window only holds the newest 50 entries and may no longer include them.

Keep `pi-durable`'s defaults of `whenBusy: "followUp"` and `followUpMode: "one-at-a-time"`. Each queued message gets its own run and its own reply, so there is no coalescing to handle.

### Turn Records & Per-Channel Ordering

Migration `0002` adds one table to `GatewayDb`, `discord_turns`:

| Column               | Purpose                                                            |
| -------------------- | ------------------------------------------------------------------ |
| `discord_message_id` | Primary key. Also the `requestId`.                                 |
| `discord_channel_id` | Where to reply.                                                    |
| `session_id`         | The session chosen at admission, so a later `/new` cannot move it. |
| `reply_message_id`   | The first reply message, set as soon as Discord returns its ID.    |
| `created_at`         | Recovery order.                                                    |
| `completed_at`       | `NULL` until the reply or failure notice is delivered.             |

Check attachment limits from the message metadata first. If one is over the limit, reply with the reason and stop: no turn row is created.

Keep an in-memory `Semaphore.make(1)` per `discordChannelId`. `MessageCreate` holds the permit while it:

1. Resolves the session and model (rules below).
2. Inserts the `discord_turns` row with `ON CONFLICT DO NOTHING`. If the row already exists, this is a duplicate event: stop.
3. Saves attachments and calls `startTurn`.

If step 3 fails (for example, a download error), post a failure notice, react `❌`, and set `completed_at`. On shutdown (`harness_closed` or fiber interruption), leave the row unfinished instead.

It releases the permit before consuming the stream. `/fork`, `/new`, and `/model` take the same permit when they change a binding or model, so neither can change between routing and admission. `/stop` does not take it.

### Channel & Thread Resolution Rules

Supported channels: `ChannelType.GuildText`, `ChannelType.PublicThread`, `ChannelType.PrivateThread`. Ignore messages anywhere else.

`BackendRouter` takes one `channelName` key. The router passes the first of these that exists in `config.models.channels`:

1. `channel.id` (snowflake)
2. `channel.name`
3. If thread: `channel.parentId`, then `channel.parent?.name`

With no match, `BackendRouter` falls back to `config.models.default`.

Routing decision tree inside the per-channel semaphore:

1. **Already bound (`GatewayDb.getChannelSession(channel.id)` is `Some`):**
   - Resolve the model (`session.modelOverride` -> channel config -> `config.models.default`). If it differs from the session's current `modelId`, call `setModel` before `startTurn`.
2. **Unbound text channel (`!channel.isThread()`):**
   - Call `createSession({ channelName })`, which resolves the model and defaults `cwd` to `$HOME`.
   - Persist `channel_sessions` (`kind: "channel"`, `parentChannelId: null`, `parentSessionId: null`, `forkEntryId: null`, `modelOverride: null`, `defaultProjectPath: null`).
3. **Unbound thread (`channel.isThread()`):**
   - **Native message-anchored fork detection:** When `channel.type === ChannelType.PublicThread` and `channel.parentId !== null` and the parent is a `GuildText` channel:
     - In Discord's data model, a thread created from a channel message always shares the starter message's exact snowflake ID (`thread.id === starterMessage.id`).
     - Query `GatewayDb.getMessageByDiscordId(channel.id)` directly (local, zero REST latency, and works even if the starter message was later deleted or uncached).
     - Verify `starterRecord.discordChannelId === channel.parentId`.
   - **If there is no `starterRecord` but an unfinished `discord_turns` row has `channel.id` as its `discord_message_id` or `reply_message_id`:** the starter message is still queued or streaming and has no entry to fork from. Reply `"Still working on that message. Send this again once it finishes."` and leave the thread unbound.
   - **If `starterRecord` matches (`Some`):**
     - Call `forkSession(starterRecord.sessionId, starterRecord.entryId)`. The fork starts with the model, `cwd`, and thinking level committed at that entry, even if the parent channel later switched models or ran `/new`.
     - Store the fork's `modelId` (from `getSession`) as `modelOverride`, always. Otherwise the next message would re-resolve the model from channel config and replace it. `/model default` clears it. `/fork` uses this same binding code.
     - Persist `defaultProjectPath` from the parent channel row.
     - Upsert `channel_sessions` (`discordChannelId: channel.id`, `sessionId: forkedSessionId`, `parentChannelId: channel.parentId`, `parentSessionId: starterRecord.sessionId`, `forkEntryId: starterRecord.entryId`, `kind: "fork"`).
     - Add a best-effort `🌿` reaction on the triggering message.
   - **If no `starterRecord` matches (standalone public thread, private thread, or thread off a pre-bot message):**
     - Look up the parent channel's `channel_sessions` row (if bound) to inherit `defaultProjectPath`.
     - Call `createSession({ channelName, cwd })` with the parent channel's config key and `defaultProjectPath` (when set).
     - Upsert `channel_sessions` (`kind: "fresh"`, `parentChannelId: channel.parentId ?? null`, `parentSessionId: null`, `forkEntryId: null`, `modelOverride: null`, `defaultProjectPath`).

### Inbound Attachments

- **Images (`image/png`, `image/jpeg`, `image/webp`, `image/gif`):**
  - Enforce caps: max 10 MB per image, max 4 images per message.
  - Save to `<dataDir>/attachments/<discordAttachmentId>-<sanitizedFilename>` and build `@earendil-works/pi-ai` `ImageContent` blocks (normalized via `@earendil-works/pi-durable/images/pi-images/node` when oversized) in `UserInput` alongside the user's text block.
  - Also append the saved-path note described below. Part 2's CLI providers replace image blocks with `[image omitted: ...]`, so the path is the only way a CLI can open the image.
- **Other files (PDF, text, code, logs, audio):**
  - Enforce cap: max 25 MB per attachment.
  - Save to `<dataDir>/attachments/<discordAttachmentId>-<sanitizedFilename>` and append a structured note to the text block (`[Attached file saved at: <absolutePath> (<mimeType>, <bytes> bytes)]`) so `CodingTools` (`read` / `bash`) and CLI providers can inspect them directly.
- For `message_map.contentText` and daily JSONL `Transcripts`, combine the user's trimmed text with compact attachment labels (e.g., `[attachment: screenshot.png]`) so image-only messages remain searchable in FTS5.

### Write Ordering

1. **User message:** on `Accepted`, record `{ discordMessageId, discordChannelId, sessionId, entryId, role: "user", contentText, createdAt }`, with `createdAt` converted from `message.createdTimestamp` to `DateTime.Utc`. This happens before generation finishes, so the message is forkable mid-turn.
2. **First reply message:** save its ID to `discord_turns.reply_message_id` as soon as Discord returns it.
3. **Reply:** on `Completed`, write the final text to Discord one message at a time, recording each one right after Discord accepts it and before sending the next:
   - Every chunk of a split reply stores its own text and the shared answer `entryId`. Creating a thread on **any** chunk forks at the same assistant entry, and FTS5 indexes each chunk once.
   - A `> 6,000` character reply sent as a preview plus `response.md` stores the full text under that one message ID.
4. **Finish:** set `completed_at` after the last reply message is recorded, or after the stopped or failure notice is sent.

Recording a message means `Transcripts.append` first, then `GatewayDb.recordMessage`. Skip both when `message_map` already has the row with the same `entryId` and text. A crash between the two writes can repeat a JSONL line but never lose one, so `Transcripts.readSince` keeps only the last line per `discordMessageId`.

### Recovery After a Restart

On `ClientReady`, load `discord_turns` rows where `completed_at IS NULL`, in `created_at` order. For each row, fetch the Discord message and run the same turn handler with the stored `session_id` and `requestId`, admitting them one at a time. Live `MessageCreate` handlers wait on a `Latch` that opens once every row has been admitted or skipped, so a new message can never run ahead of an older one. Recovery waits for admission only, not for replies.

- If the input was admitted before the crash, `resumeTurn` attaches to the running or settled submission without downloading attachments again. A user message that is already recorded keeps its original text, even if it was edited since.
- If it was not admitted, check the access gate and attachment limits again, then rebuild the input and admit it. If the message is no longer allowed, mark the row complete without running the model. Prompts posted by `/fork` are authored by the bot itself, so they skip the author check.
- If `reply_message_id` is set, edit that message instead of posting a new one.
- If the message or channel is gone or inaccessible, mark the row complete.
- If a row fails for any other reason before admission, log it, leave it for the next start, and continue with the next row.
- On shutdown (`harness_closed` or fiber interruption), leave the row unfinished and post no error, so the next start picks it up.

Delivery is at-least-once. If the process dies between Discord accepting a message and the ID being saved, or partway through a split reply, recovery can repeat those messages. That is acceptable for a single-user bot and avoids tracking delivery per chunk. Messages sent while the bot is offline are not backfilled; they never get a `👀`, so resend them.

---

## 3. Throttled Streamer, Code-Fence Splitting & Reactions (`streamer.ts` & `format.ts`)

### Submission-Scoped Live Streaming (`streamer.ts`)

- **Input:** one fiber per turn consumes its `TurnEvent` stream, which is already scoped to a single submission:
  - `TextDelta` appends to the preview buffer.
  - `ToolCall`, `CliToolUse`, and `AttemptFailed` mark the buffer to be replaced by the next `TextDelta`, so the preview converges on the final answer. The message already on Discord stays up until then.
  - `Completed.text` is the authoritative final text.
- **800 ms coalesced edit loop (leading + trailing flush):**
  - Store the latest preview snapshot in an Effect `Ref` paired with a wake `Latch` (instead of delaying every token delta in a queue).
  - Do not post an empty placeholder message before the first visible text delta arrives; rely on typing + reactions until text is ready.
  - On first non-empty text, send the initial reply message (`allowedMentions: { repliedUser: false }`), then flush updated text at most once every **800 ms** (`Duration.millis(800)`).
  - Cap live preview edits at 1,950 characters (`head + "\n..."`) so in-flight edits never breach Discord's 2,000-character limit; full splitting or attachment upload happens once on final authoritative flush.
  - Transient Discord edit errors during live preview log a warning and retry on the next tick without aborting the `pi-durable` turn.
  - When the turn settles, stop the edit loop and wait for any in-flight edit before writing the final answer, stopped marker, or error, so a late preview edit can never overwrite it.
- **Final writes:** retry each answer chunk, stopped marker, and failure notice on `request_failed`, up to 10 times with exponential backoff capped at 30 seconds. Shutdown can interrupt the wait, which leaves the row for recovery. `unavailable` (deleted channel or lost access) is permanent, so the row is marked complete.
- **Typing indicator & reactions:**
  - Start a scoped typing fiber (`channel.sendTyping()` on `Schedule.spaced("8 seconds")`, best-effort) interrupted immediately when the turn settles.
  - Reactions (all best-effort, never failing a turn if permissions are missing):
    - `👀` on admission
    - `⚙️` on the first `ToolCall` or `CliToolUse`
    - `✅` on `Completed` (removing the bot's `👀` and `⚙️`)
    - `❌` on `turn_failed` (removing `👀` and `⚙️`)
    - `🌿` on the first message of an auto-forked thread
  - When the stream fails with `PiDurableError`:
    - `turn_aborted`: append `_(stopped)_` to the active preview, trimming the preview to fit 2,000 characters (or reply `"Stopped."` if nothing was streamed), and remove `👀` / `⚙️`.
    - `turn_failed`: post a concise, sanitized error notice and react `❌`.
    - `harness_closed`: do nothing; recovery finishes the turn on the next start.

### 2,000-Character Code-Fence Splitter & Large Attachments (`format.ts`)

- Pure function `splitDiscordMessage(text: string, maxLen = 2000): ReadonlyArray<string>`:
  - Returns `[text]` when `text.length <= maxLen` (or `["_(empty response)_"]` when blank and no attachments).
  - Searches backward from the safe split budget in order: blank line (`\n\n`), single newline (`\n`), whitespace (` `), then safe hard cut (never splitting UTF-16 surrogate pairs mid-emoji).
  - Tracks open fenced code blocks (` ``` ` or `~~~`, preserving fence character, length, and info string such as ` ```ts `). When splitting inside an open fence, reserves space for the closing fence at the end of chunk `i` and reopens the matching fence at the start of chunk `i + 1`.
  - Invariant: every emitted chunk satisfies `1 <= chunk.length <= maxLen`, and every fence the splitter cuts is closed and reopened. A fence the model itself left open stays open.
- **Large output threshold (`> 6,000` characters):**
  - Inline split via `splitDiscordMessage` for responses up to `6,000` characters.
  - Above `6,000` characters, attach the complete Markdown as `new AttachmentBuilder(Buffer.from(fullText, "utf8"), { name: "response.md" })` paired with a concise fence-balanced preview (~1,500 chars + `"\n\n_(Full response attached as response.md)_"`).

---

## 4. Phase 1 Slash Commands (`commands.ts`)

All commands are registered at guild scope via `Routes.applicationGuildCommands(applicationId, guildId)` using `SlashCommandBuilder`, use `flags: MessageFlags.Ephemeral` where ephemeral, and call `interaction.deferReply(...)` before any SQLite, `pi-durable`, or REST work so Discord's 3-second interaction deadline is never exceeded:

| Command       | Options                                                   | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`/fork`**   | `name?: string`, `message_id?: string`, `prompt?: string` | Forks from `message_id` or the latest recorded message in the channel. Rejects a `message_id` whose recorded `discordChannelId` is not the current channel, so private thread history cannot be forked from elsewhere. An unfinished target gets the same "still working" reply as native forks. See below for thread creation.                                                                                               |
| **`/new`**    | `name?: string`, `model?: string` (autocomplete)          | Validates `model` via `BackendRouter`, passes it to `createSession`, and stores it as the new binding's `modelOverride` (`null` when omitted). With `name` in a text channel, creates a standalone public thread bound to a fresh session (`kind: "fresh"`). Otherwise rebinds the current channel/thread to a fresh session, keeping `defaultProjectPath`. Older `message_map` rows stay, so older messages remain forkable. |
| **`/model`**  | `model?: string` (autocomplete)                           | No arg: shows the effective model and its source (`session override` / `channel default` / `global default`). `default`: clears `model_override` and calls `setModel` with the resolved default. Any valid model ID: binds the channel if unbound, saves `model_override`, and calls `setModel`. Autocomplete returns up to 25 matches from `BackendRouter.listModels()`.                                                     |
| **`/stop`**   | none                                                      | Calls `abortTurn(sessionId)` for the current channel/thread, cancelling the active run and withdrawing queued messages. Also aborts the sessions of unfinished turns in this channel, so it still works after `/new`. Replies ephemerally if idle or unbound.                                                                                                                                                                 |
| **`/status`** | none                                                      | Ephemeral card: binding (`kind`, `sessionId`, fork lineage), model and its source, `cwd`, busy/idle, server uptime, and gateway ping.                                                                                                                                                                                                                                                                                         |

`/fork` and named `/new` create the session first, then the Discord thread, then the binding, so the new thread is only unbound for one SQLite write after Discord returns it.

`/fork` thread creation:

- In a text channel: `targetMessage.startThread(...)`, falling back to `channel.threads.create` if the message is deleted or already has a thread.
- In a public thread: a sibling public thread in the parent channel.
- In a private thread: reject ephemerally. A public sibling would expose private history.

After binding, it posts a `🌿` header and replies with `<#newThreadId>`. If `prompt` is set (max 2,000 characters), it posts the prompt verbatim as its own message and runs it as a normal turn under that message's ID, so recording and recovery work unchanged.

---

## 5. Module Layout & Golden Tests for Part 3

```text
packages/server/src/discord/
├── access.ts              # Pure allowlist, guild, bot, and MessageType access-control gate
├── format.ts              # 2,000-char code-fence-aware splitter, >6,000-char response.md packager, safe attachment filenames
├── transport.ts           # Minimal DiscordTransport interface (messages, edits, threads, reactions, typing, slash registration)
├── streamer.ts            # TurnEvent consumer, 800ms coalesced edit loop, typing & reaction lifecycle
├── sessions.ts            # ChannelSessions: per-channel semaphore, session binding, starter-message forking, model resolution
├── attachments.ts         # Attachment limits, downloads, and UserInput building
├── router.ts              # DiscordRouter: turn admission, message recording, restart recovery
├── commands.ts            # SlashCommandBuilder definitions, /model autocomplete, and /fork, /new, /model, /stop, /status handlers
├── client.ts              # discord.js@14.28.1 Gateway/REST adapter + DiscordService Layer.effect (wired into index.ts)
└── testing.ts             # In-memory DiscordTransport fake and shared test setup
```

Part 3 also adds `logging.ts` (daily JSONL log files with 14-day retention, per [005-observability.md](./005-observability.md) step 1) and `runtime/images.ts` (image fitting, so `discord/` never imports `pi-durable`), and touches `storage/gateway-migrations.ts` and `storage/gateway-db.ts` (`discord_turns`), `storage/transcripts.ts` (dedupe in `readSince`), and `runtime/pi-durable.ts` (`startTurn`).

### Golden Tests for Part 3 (per `beansie-tests`)

Run entirely in-process against real SQLite (`GatewayDb`, `Transcripts`, `PiDurableService` with `@earendil-works/pi-ai`'s `faux` provider) and an in-memory `DiscordTransport` fake (zero live Discord network calls):

1. **`format.test.ts` - Code-fence splitter & large attachment threshold:**
   - Splits multi-paragraph text and text inside labeled code fences (` ```ts `, `~~~`) while closing and reopening fences with every chunk strictly `<= 2000` chars and surrogate-pair safe.
   - Switches replies `> 6000` chars to a balanced preview + `response.md` attachment.
2. **`router-and-fork.test.ts` - Access control, streaming, native thread fork & recovery:**
   - Rejects unauthorized users, wrong guild, bot messages, and `MessageType.ThreadCreated` system notices with zero DB writes or LLM calls.
   - Binds a channel message to a root `pi-durable` conversation, records user and assistant `message_map` + daily JSONL `Transcripts`, and emits coalesced edits with `👀` -> `⚙️` -> `✅` reactions.
   - Forks natively when an unbound `PublicThread` arrives with `thread.id` matching an earlier channel message (including chunk 2 of a split assistant reply), binding `kind: "fork"`, reacting `🌿`, and diverging independently from the parent channel.
   - Ignores a duplicate `MessageCreate`, and answers two messages sent back to back with one reply each.
   - Leaves a thread unbound when its starter message is still streaming, then forks correctly once it finishes.
   - Restarts mid-turn without Gateway replay: the turn finishes, edits the existing reply, a live message sent during recovery runs after it, and `readSince` returns each message once.
3. **`commands.test.ts` - Phase 1 slash commands:**
   - `/fork` pre-binds a forked thread from a text channel (and creates a sibling thread in the parent channel when invoked inside a public thread), keeps the checkpoint model, and is rejected in a private thread or for a message from another channel.
   - `/model` validates via `BackendRouter`, binds an unbound channel if needed, persists `model_override`, updates the session model, and resets cleanly with `/model default`.
   - `/new` rebinds to a fresh root conversation, keeps an explicit `model` on the first prompt, and does so without breaking forks off earlier messages.
   - `/stop` aborts an in-flight turn cleanly, and `/status` reports accurate session, model, `cwd`, and busy state.
