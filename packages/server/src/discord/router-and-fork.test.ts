import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MessageType } from "discord.js";
import { Effect, Fiber, Option } from "effect";
import { describe, expect, it } from "vitest";

import { PiDurableService } from "../runtime/pi-durable.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import { Transcripts } from "../storage/transcripts.ts";
import {
  BOT,
  echoPrompts,
  getBinding,
  handle,
  longAnswer,
  recoverTurns,
  runScoped,
  setupDiscord,
  STRANGER,
  waitUntil,
} from "./testing.ts";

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

  it("finishes an interrupted turn after a restart before answering newer messages", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      const first = discord.post(general, "one");
      faux.setResponses([longAnswer(20_000)]);

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        yield* Effect.forkScoped(handle(first));
        yield* waitUntil(() => discord.replyTo(first) !== undefined);
      }).pipe(Effect.scoped, Effect.provide(layer));
      expect([...first.reactions]).toEqual(["👀"]);

      first.content = "edited while offline";
      faux.setResponses([echoPrompts, echoPrompts]);
      yield* Effect.gen(function* () {
        const second = discord.post(general, "two");
        const live = yield* Effect.forkChild(handle(second));
        yield* recoverTurns;
        yield* Fiber.join(live);

        expect(discord.botMessages(general).map(({ content }) => content)).toEqual([
          "small heard [one]",
          "small heard [one | two]",
        ]);
        expect([...first.reactions]).toEqual(["✅"]);
        expect((yield* readTranscripts).map(({ contentText }) => contentText)).toEqual([
          "one",
          "small heard [one]",
          "two",
          "small heard [one | two]",
        ]);
        expect(yield* GatewayDb.use((db) => db.listUnfinishedTurns())).toEqual([]);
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
