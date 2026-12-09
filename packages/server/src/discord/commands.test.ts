import { Effect, Fiber } from "effect";
import { describe, expect, it } from "vitest";

import { GatewayDb } from "../storage/gateway-db.ts";
import {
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

describe("DiscordCommands", () => {
  it("forks into bound threads without exposing other channels or private history", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      const other = discord.addChannel("other");
      faux.setResponses([echoPrompts, echoPrompts, echoPrompts, echoPrompts]);

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        expect(yield* runCommand(general, "fork", {}, STRANGER)).toBe("Not authorized.");
        const first = discord.post(general, "one");
        yield* handle(first);
        yield* runCommand(general, "model", { model: "faux/large" });
        yield* handle(discord.post(general, "two"));

        const reply = yield* runCommand(general, "fork", {
          message_id: first.id,
          name: "branch",
          prompt: "from here",
        });
        const thread = discord.channels.get(first.id);
        if (thread === undefined) {
          return yield* Effect.die("The fork did not start from the target message");
        }
        expect(reply).toContain(`<#${thread.id}>`);
        const prompt = discord.botMessages(thread).find(({ content }) => content === "from here");
        expect(discord.replyTo(prompt ?? first)?.content).toBe("small heard [one | from here]");
        const parent = yield* getBinding(general);
        const fork = yield* getBinding(thread);
        expect(fork).toMatchObject({
          kind: "fork",
          parentSessionId: parent?.sessionId,
          modelOverride: "faux/small",
        });

        yield* runCommand(thread, "fork", { name: "sibling" });
        const sibling = [...discord.channels.values()].find(({ name }) => name === "sibling");
        expect(sibling?.parent?.id).toBe(general.id);
        expect(sibling && (yield* getBinding(sibling))).toMatchObject({
          kind: "fork",
          parentChannelId: general.id,
          parentSessionId: fork?.sessionId,
        });

        const channelCount = discord.channels.size;
        const privateThread = discord.addThread(general, { isPrivate: true });
        yield* handle(discord.post(privateThread, "secret"));
        expect(yield* runCommand(privateThread, "fork")).toContain("cannot be forked");
        const secret = yield* GatewayDb.use((db) => db.getRecentMessages(privateThread.id, 1));
        const messageId = secret[0]?.discordMessageId ?? "";
        expect(yield* runCommand(other, "fork", { message_id: messageId })).toContain(
          "not part of this channel",
        );
        expect(discord.channels.size).toBe(channelCount + 1);
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);

  it("switches models and starts fresh sessions while older messages stay forkable", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const research = discord.addChannel("research");
      faux.setResponses([echoPrompts, echoPrompts, echoPrompts, echoPrompts]);

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        expect(yield* runCommand(research, "model")).toBe("Model: `faux/large` (channel default)");
        expect(yield* runCommand(research, "model", { model: "faux/nope" })).toContain(
          'Unknown model "faux/nope"',
        );
        expect(yield* getBinding(research)).toBeUndefined();

        yield* runCommand(research, "model", { model: "faux/small" });
        const original = yield* getBinding(research);
        expect(original).toMatchObject({ kind: "channel", modelOverride: "faux/small" });
        const first = discord.post(research, "one");
        yield* handle(first);
        expect(discord.replyTo(first)?.content).toBe("small heard [one]");

        yield* runCommand(research, "model", { model: "default" });
        expect(yield* getBinding(research)).toMatchObject({ modelOverride: null });
        const second = discord.post(research, "two");
        yield* handle(second);
        expect(discord.replyTo(second)?.content).toBe("large heard [one | two]");

        yield* runCommand(research, "new", { model: "faux/small" });
        const fresh = yield* getBinding(research);
        expect(fresh?.sessionId).not.toBe(original?.sessionId);
        const third = discord.post(research, "three");
        yield* handle(third);
        expect(discord.replyTo(third)?.content).toBe("small heard [three]");

        const thread = discord.addThread(research, { id: second.id });
        const branched = discord.post(thread, "branch");
        yield* handle(branched);
        expect(discord.replyTo(branched)?.content).toBe("large heard [one | two | branch]");
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);

  it("stops a running turn, even after /new, and reports the session status", async () => {
    const program = Effect.gen(function* () {
      const { baseDir, discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      faux.setResponses([longAnswer(20_000)]);

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        expect(yield* runCommand(general, "stop")).toBe("There is no conversation here yet.");
        const message = discord.post(general, "go");
        const turn = yield* Effect.forkChild(handle(message));
        yield* waitUntil(() => discord.replyTo(message) !== undefined);

        const binding = yield* getBinding(general);
        const status = yield* runCommand(general, "status");
        expect(status).toContain(`\`${binding?.sessionId}\` (channel)`);
        expect(status).toContain("`faux/small` (global default)");
        expect(status).toContain(baseDir);
        expect(status).toContain("busy");

        yield* runCommand(general, "new");
        expect(yield* runCommand(general, "stop")).toBe("Stopped.");
        yield* Fiber.join(turn);
        expect(discord.replyTo(message)?.content).toMatch(/^word [^]*_\(stopped\)_$/u);
        expect([...message.reactions]).toEqual([]);
        expect(yield* GatewayDb.use((db) => db.listUnfinishedTurns())).toEqual([]);
        expect(yield* runCommand(general, "status")).toContain("idle");
        expect(yield* runCommand(general, "stop")).toBe("Nothing is running here.");
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);
});
