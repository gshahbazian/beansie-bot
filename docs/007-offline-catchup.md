# `beansie-bot` - Lazy Offline Message Catch-Up Design

> Companion to [004-discord-service.md](./004-discord-service.md) and [006-http-api-and-alerts.md](./006-http-api-and-alerts.md).  
> Verified against `@earendil-works/pi-durable@1.8.0` (`SubmissionDraft` `type: "write"`, `UserEntry`), `discord.js@14.28.1` (`channel.messages.fetch`, `ShardReconnecting`, `ShardReady`, `ShardResume`), and landed Part 3 code on `main` (`120cbbe`).

---

## 1. Goal & Behavior

When the Mac mini is offline (reboot, power cut, network drop) and misses Discord messages sent in an existing channel or thread, `beansie-bot` absorbs those missed messages passively into the conversation context on the **next live message** (`M_now`) in that channel or thread:

- **No stale auto-replies:** Missed messages are written passively into the transcript without triggering LLM runs or tool calls, so old or superseded instructions never execute unexpectedly on boot or gateway replay.
- **Full context, search & forking:** Each caught-up message gets a real `pi-durable` `UserEntry`, a `message_map` row (FTS5-indexed), and a daily JSONL `Transcripts` entry, so the model sees them in order before `M_now`, the nightly Dream job includes them, and right-clicking a caught-up message -> "Create Thread" forks at that exact point.
- **Visual confirmation:** Each caught-up message gets a best-effort `📥` reaction so you can see it was absorbed into context. To ask beansie to answer what it missed, send `"catch up"` or `"?"` in that channel.

---

## 2. Mechanism

### Independent Pre-Gap Checkpoint (`channel_sessions.catchup_cursor_message_id`)

Do **not** derive the catch-up watermark from `message_map`'s latest row: startup recovery can post a fresh assistant reply _after_ missed messages were sent, and a failed history fetch followed by a successful live turn `M_now` would advance `message_map` past the missed messages and permanently erase the gap.

Instead, add one nullable `catchup_cursor_message_id` (`DiscordId`) column to `channel_sessions` (migration `0003`):

- **Upgrade backfill in migration `0003`:** Populate `catchup_cursor_message_id` for existing `channel_sessions` rows from the latest recorded `role = 'user'` message in `message_map` matching `(discord_channel_id, session_id)` (`CAST(MAX(CAST(discord_message_id AS INTEGER)) AS TEXT)`). Because migrations run before startup recovery, existing channels retain their exact pre-upgrade cursor and never skip an upgrade gap on their first live message.
- Initialize `catchup_cursor_message_id` when a newly bound channel records its first live message.
- During normal caught-up operation (`caughtUpChannels.has(channel.id)`), advance `catchup_cursor_message_id` to `max(current, message.id)` when a live turn's user message is recorded.
- **Never** advance `catchup_cursor_message_id` from startup recovery replies or from a live turn whose catch-up fetch failed. If a fetch fails, `channel.id` stays out of `caughtUpChannels` and `catchup_cursor_message_id` stays pinned at its pre-gap value so the next message retries the missed interval.

### Reconnect Replay Suppression & Lazy Per-Channel Gate

Maintain three in-memory states inside `DiscordRouter`, scoped strictly to the configured guild's shard (`guild.shardId`, ignoring shard events from any unrelated shard):

- `reconnecting`: boolean set to `true` on `Events.ShardReconnecting` for the configured guild's shard (which fires before Discord replays queued `MessageCreate` events during a resumable reconnect) and cleared to `false` on `Events.ShardReady` and `Events.ShardResume` for that same shard.
  - While `reconnecting === true`, ignore inbound `MessageCreate` events on the live admission path so replayed offline prompts never trigger live LLM turns before `ShardResume`; they will be absorbed passively on the next post-resume message.
- `connectionGeneration`: monotonic integer incremented on every `Events.ClientReady`, `Events.ShardReconnecting`, `Events.ShardReady`, and `Events.ShardResume` for the configured guild's shard.
- `caughtUpChannels`: `Set<string>` cleared whenever `connectionGeneration` increments.

On a live `MessageCreate` (`M_now`) once `reconnecting === false`, capture `const gen = connectionGeneration` immediately on entry (before the fast-path check so both fast-path and catch-up turns carry `gen`), then inside the channel's `Semaphore(1)` permit, after startup recovery's `Latch` opens and after resolving an already-bound `channel_sessions` row:

1. **Duplicate / already-ingested guard (including post-write crash recovery):** Under the channel permit before admitting a live turn, check:
   - `GatewayDb.getMessageByDiscordId(M_now.id)`
   - `GatewayDb.hasDiscordTurn(M_now.id)`
   - `PiDurableService.findPassiveSubmission(session.sessionId, "catchup:" + M_now.id)` (checking `tx.submissionByRequest` for a durable passive `write` committed before a crash that interrupted `Transcripts` / `message_map` recording). If found with a committed `entry`, complete its recording via Part 3's `Transcripts.append` + `GatewayDb.recordMessage` write order (since `GatewayDb.recordMessage` upserts by `discordMessageId` and Part 3's `Transcripts.readSince` deduplicates by keeping the last line per `discordMessageId`, re-running this repair after a crash between the two writes is idempotent on read) and stop without admitting `M_now` as a live turn.
2. **Fast path:** If `caughtUpChannels.has(channel.id)` and `connectionGeneration === gen`, skip catch-up immediately (zero REST calls during normal operation).
3. **Read checkpoint:** Read `cursor = session.catchupCursorMessageId`. If `null` (brand-new channel with no prior caught-up message), add `channel.id` to `caughtUpChannels` (only if `connectionGeneration === gen`) and continue.
4. **Fetch with `cache: false`:** Fetch up to 50 messages immediately preceding `M_now`:
   ```ts
   channel.messages.fetch({ before: M_now.id, limit: 50, cache: false });
   ```
   - `before: M_now.id` ensures that if more than 50 messages arrived while offline, beansie captures the **50 most recent** messages leading directly into `M_now` rather than leaving a gap right before `M_now`.
   - `cache: false` prevents `discord.js` from caching fetched messages and silently suppressing delayed `MessageCreate` events for them.
5. **Filter fetched messages:**
   - Keep only messages with `BigInt(msg.id) > BigInt(cursor)`.
   - Apply the exact same `access.ts` gate (`!author.bot`, `webhookId === null`, `MessageType.Default` or `MessageType.Reply`, `guildId`, `allowedUserIds`, non-empty content or attachment).
   - Exclude any message ID already present in `message_map` (`GatewayDb.getMessageByDiscordId`) OR `discord_turns` (`GatewayDb.hasDiscordTurn`, checking both unfinished and completed rows so a failed turn without a `message_map` row is never passively re-ingested).
   - Sort ascending by `BigInt(msg.id)` (chronological order).
6. **Commit checkpoint only after success & matching generation:** Only after **every** selected missed message has been passively written to `pi-durable` and recorded in `Transcripts` + `message_map` without error, call `GatewayDb.advanceCatchupCursor(channel.id, highestIngestedId, () => connectionGeneration === gen)`. Because `GatewayDb.advanceCatchupCursor` invokes the guard predicate synchronously inside the SQLite transaction right before executing the synchronous `node:sqlite` `UPDATE`, no `ShardReconnecting` event can interleave between the generation check and the cursor write. If the write succeeds and `connectionGeneration === gen` still holds, add `channel.id` to `caughtUpChannels`. Likewise, when `M_now` is later recorded, call `GatewayDb.advanceCatchupCursor(channel.id, M_now.id, () => caughtUpChannels.has(channel.id) && connectionGeneration === gen)` so neither a mid-turn disconnect nor SQLite pool wait can ever advance the cursor past a new gap.

### Passive Ingestion (`PiDurableService.appendPassiveUserMessage`)

Add one small helper to `PiDurableService` (`packages/server/src/runtime/pi-durable.ts`):

- Calls `conversation.submit({ type: "write", requestId: `catchup:${missed.id}`, entry: { kind: UserEntry.kind, model: [userMessage] } }, ctx)` and awaits `submission.wait(ctx)` to obtain the committed `entry: EntryId`.
- Because `type: "write"` appends to the transcript without starting a generation run, no LLM call or tool runs for the missed message.
- Using a namespaced `requestId` (`catchup:${missed.id}`) makes catch-up idempotent across crashes and disjoint from live `input` submissions.
- Prefix each caught-up message's model text with a compact header so the model knows there was no intervening reply:
  ```text
  [Sent while beansie-bot was offline at 2026-12-08T21:14:00Z]
  <message text>
  ```
- Handle attachments with the same bounded download + saved-path note pipeline from [004-discord-service.md](./004-discord-service.md); if an attachment exceeds caps or fails to download during catch-up, include a compact `[attachment skipped: <reason>]` note rather than blocking `M_now`.
- Record each caught-up message using Part 3's write order (`Transcripts.append` first, then `GatewayDb.recordMessage`) with `createdAt` from `missed.createdTimestamp`.
- Add a best-effort `📥` reaction on `missed`.

### Failure Isolation

- If `channel.messages.fetch` or a passive write fails, log a warning, leave `channel.id` out of `caughtUpChannels`, leave `catchup_cursor_message_id` unchanged (retaining the failed interval for retry), and proceed with `M_now` without failing the live turn.

---

## 3. Scope & Golden Tests (per `beansie-tests`)

Touched files when scheduled (fits cleanly alongside Part 4 or immediately after Part 3):

- `packages/server/src/storage/gateway-migrations.ts` & `gateway-db.ts` (`0003` `catchup_cursor_message_id` column, `advanceCatchupCursor`, `hasDiscordTurn`)
- `packages/server/src/runtime/pi-durable.ts` (`appendPassiveUserMessage`, `findPassiveSubmission`)
- `packages/server/src/discord/transport.ts` & `client.ts` (`fetchMessagesBefore(channelId, beforeMessageId, limit): Effect.Effect<ReadonlyArray<FetchedMessage>, DiscordError>` with `cache: false`, plus `reconnecting` state wired to `ShardReconnecting` / `ShardReady` / `ShardResume`)
- `packages/server/src/discord/router.ts` (`caughtUpChannels` set + passive catch-up before `M_now` admission)

### Golden Test (`catchup.test.ts`)

1. **Passive catch-up, recovery watermark safety & replay suppression:**
   - Seed a bound channel with 1 completed turn (`catchup_cursor_message_id` set), simulate a startup-recovery reply posted _after_ 2 missed user messages + 1 failed completed `discord_turns` message + 1 bot message in the mock `DiscordTransport` history, and send `M_now`:
     - Proves the 2 missed user messages are passively appended in chronological order (even though the recovery reply has a newer snowflake), recorded in `message_map` + daily JSONL `Transcripts`, reacted `📥`, and visible in `M_now`'s prompt context with **only 1 LLM run**.
     - Proves the failed `discord_turns` message and bot message are skipped, a delayed duplicate `MessageCreate` for an already-ingested message is ignored, and a subsequent message in the same channel makes zero additional history fetches.
     - Proves creating a native thread off one of the caught-up messages forks at its exact `entryId`.
   - Proves a failed history fetch lets `M_now` succeed while keeping `catchup_cursor_message_id` pinned so the next message retries and ingests the gap.
   - Proves `MessageCreate` events arriving between `ShardReconnecting` and `ShardResume` are not admitted as live turns and are absorbed passively after resume.
