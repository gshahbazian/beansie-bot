import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Effect, Fiber, Option, Schedule } from "effect";
import { describe, expect, it } from "vitest";

import { GatewayDb } from "../storage/gateway-db.ts";
import { Transcripts } from "../storage/transcripts.ts";
import { DiscordRouter } from "./router.ts";
import {
  BOT,
  echoPrompts,
  getBinding,
  handle,
  recoverTurns,
  runScoped,
  setupDiscord,
  waitUntil,
} from "./testing.ts";

const getRecord = (messageId: string) =>
  Effect.flatMap(GatewayDb, (db) => db.getMessageByDiscordId(messageId)).pipe(
    Effect.map(Option.getOrUndefined),
  );

const readTranscripts = Effect.flatMap(Transcripts, (transcripts) =>
  transcripts.readSince("2020-01-01T00:00:00Z"),
);

const offline = ({ createdTimestamp }: { readonly createdTimestamp: number }) => {
  const sentAt = new Date(createdTimestamp).toISOString().replace(/\.\d{3}Z$/u, "Z");
  return `[Sent while beansie-bot was offline at ${sentAt}]\n`;
};

describe("offline catch-up", () => {
  it("absorbs messages missed while offline into the next turn without answering them", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      faux.setResponses(Array.from({ length: 6 }, () => echoPrompts));

      const one = discord.post(general, "one");
      const pending = yield* Effect.gen(function* () {
        yield* recoverTurns;
        yield* handle(one);
        const posted = discord.post(general, "pending");
        const binding = yield* getBinding(general);
        yield* GatewayDb.use((db) =>
          db.admitTurn({
            discordMessageId: posted.id,
            discordChannelId: general.id,
            sessionId: binding?.sessionId ?? "",
          }),
        );
        expect(binding?.catchupCursorMessageId).toBe(one.id);
        return posted;
      }).pipe(Effect.provide(layer));

      const two = discord.post(general, "two", {
        attachments: [
          {
            id: "att-1",
            name: "huge.bin",
            url: "https://cdn.example/huge.bin",
            contentType: "application/octet-stream",
            size: 30 * 1024 * 1024,
          },
        ],
      });
      const failed = discord.post(general, "broken");
      const fromBot = discord.post(general, "beep", { author: { id: BOT, bot: true } });
      const three = discord.post(general, "three");

      yield* Effect.gen(function* () {
        const db = yield* GatewayDb;
        const binding = yield* getBinding(general);
        yield* db.admitTurn({
          discordMessageId: failed.id,
          discordChannelId: general.id,
          sessionId: binding?.sessionId ?? "",
        });
        yield* db.completeTurn(failed.id, "failed");

        yield* recoverTurns;
        yield* waitUntil(() => pending.reactions.has("✅"));
        const recovered = discord.replyTo(pending);
        expect(recovered?.content).toBe("small heard [one | pending]");
        expect(BigInt(recovered?.id ?? 0)).toBeGreaterThan(BigInt(three.id));
        expect((yield* getBinding(general))?.catchupCursorMessageId).toBe(one.id);

        const callsBefore = faux.state.callCount;
        const now = discord.post(general, "now");
        yield* handle(now);

        expect(faux.state.callCount - callsBefore).toBe(1);
        const twoPrompt = `${offline(two)}two\n\n[attachment skipped: huge.bin is over 25 MB]`;
        expect(discord.replyTo(now)?.content).toBe(
          `small heard [one | pending | ${twoPrompt} | ${offline(three)}three | now]`,
        );
        expect([two, three, failed, fromBot].map(({ reactionLog }) => reactionLog)).toEqual([
          ["📥"],
          ["📥"],
          [],
          [],
        ]);
        expect(yield* getRecord(failed.id)).toBeUndefined();
        expect(yield* getRecord(fromBot.id)).toBeUndefined();
        expect((yield* readTranscripts).map(({ contentText }) => contentText)).toEqual([
          "one",
          "small heard [one]",
          "pending",
          "two\n[attachment: huge.bin]",
          "three",
          "small heard [one | pending]",
          "now",
          discord.replyTo(now)?.content,
        ]);

        const fetches = discord.historyFetches;
        yield* handle(two);
        const later = discord.post(general, "later");
        yield* handle(later);
        expect(discord.replyTo(two)).toBeUndefined();
        expect(discord.replyTo(later)?.content).toContain("| now | later]");
        expect(discord.historyFetches).toBe(fetches);

        const thread = discord.addThread(general, { id: two.id });
        const branched = discord.post(thread, "branch");
        yield* handle(branched);
        expect(discord.replyTo(branched)?.content).toBe(
          `small heard [one | pending | ${twoPrompt} | branch]`,
        );
        expect(yield* getBinding(thread)).toMatchObject({
          kind: "fork",
          forkEntryId: (yield* getRecord(two.id))?.entryId,
        });
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);

  it("retries a failed history fetch and absorbs messages replayed during a reconnect", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      faux.setResponses([
        echoPrompts,
        echoPrompts,
        echoPrompts,
        echoPrompts,
        fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.3" })], {
          stopReason: "toolUse",
        }),
        echoPrompts,
        echoPrompts,
        echoPrompts,
      ]);

      yield* Effect.gen(function* () {
        const router = yield* DiscordRouter;
        yield* recoverTurns;
        const one = discord.post(general, "one");
        yield* handle(one);

        const gap = discord.post(general, "gap");
        yield* router.setConnection("connected");
        discord.failNextHistoryFetch = true;
        const retried = discord.post(general, "retried");
        yield* handle(retried);
        expect(discord.replyTo(retried)?.content).toBe("small heard [one | retried]");
        expect(gap.reactionLog).toEqual([]);
        expect((yield* getBinding(general))?.catchupCursorMessageId).toBe(one.id);

        const next = discord.post(general, "next");
        yield* handle(next);
        expect(gap.reactionLog).toEqual(["📥"]);
        const caughtUp = `small heard [one | retried | ${offline(gap)}gap | next`;
        expect(discord.replyTo(next)?.content).toBe(`${caughtUp}]`);

        yield* router.setConnection("reconnecting");
        const callsBefore = faux.state.callCount;
        const replayed = discord.post(general, "replayed");
        yield* handle(replayed);
        expect(discord.replyTo(replayed)).toBeUndefined();
        expect(faux.state.callCount).toBe(callsBefore);

        yield* router.setConnection("connected");
        const resumed = discord.post(general, "resumed");
        yield* handle(resumed);
        expect(replayed.reactionLog).toEqual(["📥"]);
        expect(discord.replyTo(resumed)?.content).toBe(
          `${caughtUp} | ${offline(replayed)}replayed | resumed]`,
        );

        const busy = discord.post(general, "busy");
        const busyFiber = yield* Effect.forkChild(handle(busy));
        yield* getBinding(general).pipe(
          Effect.map((binding) => binding?.catchupCursorMessageId === busy.id),
          Effect.repeat({ until: (ready) => ready, schedule: Schedule.spaced("10 millis") }),
          Effect.timeout("10 seconds"),
        );
        yield* router.setConnection("connected");
        const missedWhileBusy = discord.post(general, "missed-while-busy");
        const duringBusy = discord.post(general, "during-busy");
        const duringFiber = yield* Effect.forkChild(handle(duringBusy));
        yield* Fiber.join(busyFiber);
        yield* Fiber.join(duringFiber);

        expect(discord.replyTo(busy)?.content).not.toContain("missed-while-busy");
        expect(missedWhileBusy.reactionLog).toEqual([]);
        expect((yield* getBinding(general))?.catchupCursorMessageId).toBe(busy.id);

        const afterIdle = discord.post(general, "after-idle");
        yield* handle(afterIdle);
        expect(missedWhileBusy.reactionLog).toEqual(["📥"]);
        expect(discord.replyTo(afterIdle)?.content).toContain(
          `${offline(missedWhileBusy)}missed-while-busy | after-idle]`,
        );
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);
});
