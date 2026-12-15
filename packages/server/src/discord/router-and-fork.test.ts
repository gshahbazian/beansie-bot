import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MessageType } from "discord.js";
import { ConfigProvider, Context, Effect, Fiber, FileSystem, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { describe, expect, it } from "vitest";

import { AppConfig } from "../config.ts";
import { PiDurableService } from "../runtime/pi-durable.ts";
import { GatewayDb, gatewaySqlLayer } from "../storage/gateway-db.ts";
import { Transcripts } from "../storage/transcripts.ts";
import { ChannelWorkspaces } from "./workspaces.ts";
import { ChannelSessions } from "./sessions.ts";
import {
  BOT,
  echoPrompts,
  getBinding,
  handle,
  longAnswer,
  recoverTurns,
  runCommand,
  runScoped,
  setupDiscord,
  STRANGER,
  waitUntil,
} from "./testing.ts";

const neverAnswer: typeof echoPrompts = (_context, options) =>
  new Promise((_resolve, reject) => {
    options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  });

const getRecord = (messageId: string) =>
  Effect.flatMap(GatewayDb, (db) => db.getMessageByDiscordId(messageId)).pipe(
    Effect.map(Option.getOrUndefined),
  );

const readTranscripts = Effect.flatMap(Transcripts, (transcripts) =>
  transcripts.readSince("2020-01-01T00:00:00Z"),
);

describe("DiscordRouter", () => {
  it("ignores everyone but allowed users in the configured guild", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");

      yield* Effect.gen(function* () {
        const db = yield* GatewayDb;
        const pi = yield* PiDurableService;
        const revoked = discord.post(general, "hi", { author: { id: STRANGER, bot: false } });
        yield* db.admitTurn({
          discordMessageId: revoked.id,
          discordChannelId: general.id,
          sessionId: yield* pi.createSession(),
        });
        yield* recoverTurns;
        expect(yield* db.listUnfinishedTurns()).toEqual([]);

        yield* Effect.forEach(
          [
            discord.post(general, "hi", { author: { id: STRANGER, bot: false } }),
            discord.post(general, "hi", { author: { id: BOT, bot: true } }),
            discord.post(general, "hi", { webhookId: "100000000000000009" }),
            discord.post(general, "hi", { guildId: "100000000000000009" }),
            discord.post(general, "hi", { guildId: null }),
            discord.post(general, "thread", { type: MessageType.ThreadCreated }),
            discord.post(general, "  "),
          ],
          handle,
        );

        expect(yield* getBinding(general)).toBeUndefined();
        expect(yield* readTranscripts).toEqual([]);
        expect(faux.state.callCount).toBe(0);
        expect([...discord.messages.values()].flatMap((message) => message.reactionLog)).toEqual(
          [],
        );
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  });

  it("converges on one directory when HTTP and Discord first use a channel concurrently", async () => {
    const program = Effect.gen(function* () {
      const { baseDir, discord, layer } = yield* setupDiscord();
      const channel = discord.addChannel("weather");
      yield* Effect.gen(function* () {
        const independent = Context.get(
          yield* Layer.build(ChannelWorkspaces.layer),
          ChannelWorkspaces,
        );
        const sessions = yield* ChannelSessions;
        const [http, live] = yield* Effect.all(
          [
            independent.directory({ ...channel, name: `channel-${channel.id}` }),
            sessions.directory(channel),
          ],
          { concurrency: "unbounded" },
        );
        expect(http).toBe(live);
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.readDirectory(`${baseDir}/data/channels`)).toHaveLength(1);
      }).pipe(
        Effect.provide(layer),
        Effect.provide(AppConfig.layerFrom(baseDir, "config.yaml")),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
      );
    });
    await runScoped(program);
  });

  it("keeps a channel workspace across legacy sessions, forks, renames and /new", async () => {
    const program = Effect.gen(function* () {
      const { baseDir, discord, faux, layer } = yield* setupDiscord();
      const channel = discord.addChannel("Weather");
      const cwd = `${baseDir}/data/channels/weather`;
      const prompts: Array<string> = [];
      const capturePrompt: typeof echoPrompts = (...args) => {
        prompts.push(getCurrentSystemPrompt(args[0].messages));
        return echoPrompts(...args);
      };
      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("bash", { command: "echo daily-observations > README.md" })],
          { stopReason: "toolUse" },
        ),
        echoPrompts,
        capturePrompt,
        capturePrompt,
      ]);
      yield* Effect.gen(function* () {
        yield* recoverTurns;
        const fs = yield* FileSystem.FileSystem;
        const pi = yield* PiDurableService;
        const sessions = yield* ChannelSessions;
        const sessionId = yield* pi.createSession();
        yield* sessions.bindFresh(channel, { sessionId, modelOverride: null });
        const first = discord.post(channel, "start tracking");
        yield* handle(first);
        expect(yield* fs.readFileString(`${cwd}/README.md`)).toBe("daily-observations\n");

        const thread = discord.addThread(channel, { id: first.id });
        yield* handle(discord.post(thread, "review"));
        expect(yield* runCommand(thread, "status")).toContain(cwd);
        const renamed = { ...channel, name: "forecasts" };
        discord.channels.set(channel.id, renamed);
        yield* runCommand(renamed, "new");
        yield* handle(discord.post(renamed, "continue"));
        expect(prompts[0]).toContain(`threads/${thread.id}/`);
        expect(prompts).toEqual([
          expect.stringContaining("daily-observations"),
          expect.stringContaining("daily-observations"),
        ]);
        expect(yield* runCommand(renamed, "status")).toContain(cwd);
        const other = discord.addChannel("weather");
        expect(yield* runCommand(other, "status")).toContain(`${cwd}-${other.id}`);
      }).pipe(Effect.provide(layer));
    });
    await runScoped(program);
  });

  it("moves pending legacy work into the channel directory before the harness resumes", async () => {
    const program = Effect.gen(function* () {
      const { baseDir, discord, faux, layer } = yield* setupDiscord();
      const channel = discord.addChannel("tracking");
      const message = discord.post(channel, "collect");
      faux.setResponses([neverAnswer]);
      yield* Effect.gen(function* () {
        const pi = yield* PiDurableService;
        const db = yield* GatewayDb;
        const sessionId = yield* pi.createSession();
        yield* ChannelSessions.use((sessions) =>
          sessions.bindFresh(channel, { sessionId, modelOverride: null }),
        );
        yield* db.admitTurn({
          discordChannelId: channel.id,
          discordMessageId: message.id,
          sessionId,
        });
        yield* pi.startTurn(sessionId, "collect", { requestId: message.id });
        yield* waitUntil(() => faux.getPendingResponseCount() === 0);
      }).pipe(Effect.scoped, Effect.provide(layer));
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("bash", { command: "echo resumed > result.txt" })], {
          stopReason: "toolUse",
        }),
        echoPrompts,
      ]);
      yield* Effect.gen(function* () {
        yield* recoverTurns;
        yield* waitUntil(() => message.reactionLog.includes("✅"));
        const fs = yield* FileSystem.FileSystem;
        expect(
          yield* fs.readFileString(`${baseDir}/data/channels/channel-${channel.id}/result.txt`),
        ).toBe("resumed\n");
        expect(yield* fs.exists(`${baseDir}/result.txt`)).toBe(false);
      }).pipe(Effect.provide(layer));
    });
    await runScoped(program);
  }, 20_000);

  it("keeps a missing workspace reserved across restarts and reports failures without changing the model", async () => {
    const program = Effect.gen(function* () {
      const { baseDir, discord, layer, faux } = yield* setupDiscord();
      const channel = discord.addChannel("weather");
      const pending = discord.post(channel, "collect");
      faux.setResponses([neverAnswer]);
      const fs = yield* FileSystem.FileSystem;
      const root = `${baseDir}/data/channels`;
      yield* fs.makeDirectory(`${root}/weather`, { recursive: true });
      const cwd = `${root}/weather-${channel.id}`;
      yield* Effect.gen(function* () {
        yield* recoverTurns;
        yield* runCommand(channel, "new");
        expect(yield* runCommand(channel, "status")).toContain(cwd);
        yield* Effect.forkScoped(handle(pending));
        yield* waitUntil(() => faux.getPendingResponseCount() === 0);
      }).pipe(Effect.scoped, Effect.provide(layer));
      yield* fs.remove(cwd);
      yield* Effect.gen(function* () {
        yield* recoverTurns;
        yield* waitUntil(() => discord.replyTo(pending) !== undefined);
        expect(discord.replyTo(pending)?.content).toContain("workspace missing");
        expect(faux.state.callCount).toBe(1);
        expect(yield* runCommand(channel, "model", { model: "faux/large" })).toContain(
          "workspace missing",
        );
        expect((yield* getBinding(channel))?.modelOverride).toBeNull();
        const status = yield* runCommand(channel, "status");
        expect(status).toContain("Uptime");
        expect(status).toContain(cwd);
        const message = discord.post(channel, "run");
        yield* handle(message);
        expect(discord.replyTo(message)?.content).toContain("workspace missing");
      }).pipe(Effect.provide(layer));
    });
    await runScoped(program);
  });

  it("streams a recorded reply, then forks natively from any chunk of it", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("bash", { command: "pwd" })], { stopReason: "toolUse" }),
        longAnswer(5000),
        echoPrompts,
        echoPrompts,
        echoPrompts,
      ]);

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        const first = discord.post(general, "explain");
        yield* handle(first);
        yield* handle(first);

        expect(first.reactionLog).toEqual(["👀", "⚙️", "✅"]);
        expect([...first.reactions]).toEqual(["✅"]);
        const chunks = discord.botMessages(general);
        expect(chunks).toHaveLength(3);
        const edits = chunks[0]?.edits ?? [];
        expect(edits.length).toBeGreaterThan(1);
        expect(edits.length).toBeLessThan(8);
        const previews = edits
          .slice(0, -1)
          .flatMap((edit) => edit.replace(/\n\.{3}$/u, "").split("\n\n"));
        expect(new Set(previews)).toEqual(new Set(["word ".repeat(40).trim()]));
        const chunkRecords = yield* Effect.forEach(chunks, ({ id }) => getRecord(id));
        expect(chunkRecords.map((record) => record?.contentText)).toEqual(
          chunks.map(({ content }) => content),
        );
        expect(new Set(chunkRecords.map((record) => record?.entryId)).size).toBe(1);
        expect((yield* readTranscripts).map(({ role }) => role)).toEqual([
          "user",
          "assistant",
          "assistant",
          "assistant",
        ]);

        const [second, third] = [discord.post(general, "two"), discord.post(general, "three")];
        yield* Effect.all([handle(second), handle(third)], { concurrency: "unbounded" });
        expect(discord.replyTo(second)?.content).toBe("small heard [explain | two]");
        expect(discord.replyTo(third)?.content).toBe("small heard [explain | two | three]");

        const starter = chunks[1];
        const thread = discord.addThread(general, { id: starter?.id });
        const branched = discord.post(thread, "branch");
        yield* handle(branched);

        expect(discord.replyTo(branched)?.content).toBe("small heard [explain | branch]");
        expect(branched.reactionLog).toEqual(["🌿", "👀", "✅"]);
        const parent = yield* getBinding(general);
        expect(yield* getBinding(thread)).toMatchObject({
          kind: "fork",
          parentChannelId: general.id,
          parentSessionId: parent?.sessionId,
          forkEntryId: chunkRecords[1]?.entryId,
          modelOverride: "faux/small",
        });
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);

  it("retries a final write that fails once", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      faux.setResponses([longAnswer(2500)]);
      discord.failNextSend = ({ replyTo }) => replyTo === undefined;

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        const message = discord.post(general, "explain");
        yield* handle(message);

        expect(discord.failNextSend).toBeUndefined();
        expect(discord.botMessages(general)).toHaveLength(2);
        expect([...message.reactions]).toEqual(["✅"]);
        expect(yield* GatewayDb.use((db) => db.listUnfinishedTurns())).toEqual([]);
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);

  it("leaves a thread unbound while its starter message is still streaming", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      faux.setResponses([longAnswer(1800), echoPrompts]);

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        const first = discord.post(general, "explain");
        const turn = yield* Effect.forkChild(handle(first));
        yield* waitUntil(() => discord.replyTo(first) !== undefined);

        const thread = discord.addThread(general, { id: discord.replyTo(first)?.id });
        const early = discord.post(thread, "early");
        yield* handle(early);
        expect(discord.replyTo(early)?.content).toContain("Still working on that message");
        expect(yield* getBinding(thread)).toBeUndefined();

        yield* Fiber.join(turn);
        const late = discord.post(thread, "late");
        yield* handle(late);
        expect(discord.replyTo(late)?.content).toBe("small heard [explain | late]");
        expect(yield* getBinding(thread)).toMatchObject({ kind: "fork" });
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);

  it("carries a note past a failed start and recovers the interrupted turn before newer messages", async () => {
    const program = Effect.gen(function* () {
      const { baseDir, discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      const rejected = discord.post(general, "rejected");
      const first = discord.post(general, "one");
      const note = "Started a T3 thread";
      const sqlLayer = gatewaySqlLayer(`${baseDir}/data/gateway.db`);
      faux.setResponses([longAnswer(20_000)]);

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        yield* SqlClient.SqlClient.use(
          (sql) => sql`
            CREATE TRIGGER reject_note_settlement BEFORE UPDATE OF content ON passive_notes
            WHEN new.content IS NULL
            BEGIN
              SELECT RAISE(ABORT, 'interrupted note settlement');
            END
          `,
        ).pipe(Effect.provide(sqlLayer));
        yield* GatewayDb.use((db) =>
          db.enqueuePassiveNote({
            discordChannelId: general.id,
            requestId: "launch:1",
            content: note,
          }),
        );
        const sessions = yield* ChannelSessions;
        const prepared = yield* sessions.prepareFresh(general, null);
        const missingSessionId = "999999";
        yield* sessions.bindFresh(general, { ...prepared, sessionId: missingSessionId });
        yield* handle(rejected);
        yield* sessions.bindFresh(general, prepared);

        yield* Effect.forkScoped(handle(first));
        yield* waitUntil(() => discord.replyTo(first) !== undefined);
      }).pipe(Effect.scoped, Effect.provide(layer));
      expect([...first.reactions]).toEqual(["👀"]);

      first.content = "edited while offline";
      faux.setResponses([echoPrompts, echoPrompts]);
      yield* Effect.gen(function* () {
        yield* SqlClient.SqlClient.use((sql) => sql`DROP TRIGGER reject_note_settlement`).pipe(
          Effect.provide(sqlLayer),
        );
        const second = discord.post(general, "two");
        const live = yield* Effect.forkChild(handle(second));
        yield* recoverTurns;
        yield* Fiber.join(live);

        expect(discord.botMessages(general).map(({ content }) => content)).toEqual([
          '❌ Unknown session "999999"',
          `small heard [${note} | one]`,
          `small heard [${note} | one | two]`,
        ]);
        expect([...first.reactions]).toEqual(["✅"]);
        expect((yield* readTranscripts).map(({ contentText }) => contentText)).toEqual([
          "one",
          `small heard [${note} | one]`,
          "two",
          `small heard [${note} | one | two]`,
        ]);
        expect(yield* GatewayDb.use((db) => db.listUnfinishedTurns())).toEqual([]);
        const notes = yield* SqlClient.SqlClient.use(
          (sql) => sql`SELECT content FROM passive_notes WHERE request_id = 'launch:1'`,
        ).pipe(Effect.provide(sqlLayer));
        expect(notes).toEqual([{ content: null }]);
        const binding = yield* getBinding(general);
        const session = yield* PiDurableService.use((pi) =>
          pi.getSession(binding?.sessionId ?? ""),
        );
        expect(Option.getOrThrow(session).messages).toHaveLength(4);
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);
});
