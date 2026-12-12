import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  BOT,
  echoPrompts,
  handle,
  reactTo,
  recoverTurns,
  runCommand,
  runScoped,
  setupDiscord,
  STRANGER,
} from "./testing.ts";

describe("reaction turns", () => {
  it("runs a turn on the user's reaction to a current reply and replies to it", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      faux.setResponses([echoPrompts, echoPrompts]);

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        const question = discord.post(general, "explain");
        yield* handle(question);
        const answer = discord.replyTo(question);
        if (answer === undefined) {
          return expect.unreachable();
        }

        yield* reactTo(answer, "🔍");

        expect(discord.replyTo(answer)?.content).toBe(
          'small heard [explain | The user reacted 🔍 to your message: "small heard [explain]"]',
        );
        expect([...answer.reactions]).toEqual(["✅"]);
        expect(discord.botMessages(general)).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  });

  it("ignores bots, strangers, and messages that are not current replies", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      faux.setResponses([echoPrompts]);

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        const question = discord.post(general, "explain");
        yield* handle(question);
        const answer = discord.replyTo(question);
        if (answer === undefined) {
          return expect.unreachable();
        }

        yield* reactTo(answer, "👍", { user: { id: BOT, bot: true } });
        yield* reactTo(answer, "👍", { user: { id: STRANGER, bot: false } });
        yield* reactTo(answer, "👍", { guildId: "100000000000000009" });
        yield* reactTo(question, "👍");
        yield* runCommand(general, "new");
        yield* reactTo(answer, "👍");

        expect(faux.state.callCount).toBe(1);
        expect(discord.botMessages(general)).toHaveLength(1);
        expect(answer.reactionLog).toEqual([]);
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  });

  it("posts nothing for NO_REPLY and marks the triggering message done", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      faux.setResponses([
        echoPrompts,
        fauxAssistantMessage(
          [fauxText("Let me look.\n\n"), fauxToolCall("bash", { command: "pwd" })],
          {
            stopReason: "toolUse",
          },
        ),
        fauxAssistantMessage("NO_REPLY"),
        fauxAssistantMessage([fauxText("NO_REPLY"), fauxToolCall("bash", { command: "pwd" })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(" NO_REPLY\n"),
      ]);

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        const question = discord.post(general, "explain");
        yield* handle(question);
        const answer = discord.replyTo(question);
        if (answer === undefined) {
          return expect.unreachable();
        }

        const thanks = discord.post(general, "thanks");
        yield* handle(thanks);
        expect(discord.replyTo(thanks)).toBeUndefined();
        expect(thanks.reactionLog).toEqual(["👀", "⚙️", "✅"]);
        expect([...thanks.reactions]).toEqual(["✅"]);

        yield* reactTo(answer, "❤️");
        expect(discord.replyTo(answer)).toBeUndefined();
        expect([...answer.reactions]).toEqual(["✅"]);

        expect(discord.botMessages(general)).toEqual([answer]);
        expect(discord.deleted).toHaveLength(1);
        expect(discord.deleted.filter((text) => text.includes("NO_"))).toEqual([]);
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  });
});
