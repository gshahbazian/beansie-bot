import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { Effect, Fiber, Option } from "effect";
import { describe, expect, it } from "vitest";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";

import { PiDurableService } from "../runtime/pi-durable.ts";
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

  it("summarizes a sibling fork back into its source thread, unless it is busy or was reset", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      const prompts: Array<string> = [];
      const summarize: FauxResponseFactory = ({ messages }) => {
        const prompt = messages.find(({ role }) => role === "user");
        prompts.push(typeof prompt?.content === "string" ? prompt.content : "");
        return fauxAssistantMessage("We picked plan B.");
      };
      faux.setResponses([
        echoPrompts,
        echoPrompts,
        echoPrompts,
        longAnswer(20_000),
        summarize,
        summarize,
        summarize,
      ]);

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        const first = discord.post(general, "one");
        yield* handle(first);
        expect(yield* runCommand(general, "summarize")).toBe(
          "/summarize only runs inside forked threads.",
        );

        yield* runCommand(general, "fork", { message_id: first.id, prompt: "from here" });
        const source = discord.channels.get(first.id);
        if (source === undefined) {
          return yield* Effect.die("The fork did not start from the target message");
        }
        yield* runCommand(source, "fork", { name: "sibling" });
        const sibling = [...discord.channels.values()].find(({ name }) => name === "sibling");
        if (sibling === undefined) {
          return yield* Effect.die("The sibling fork was not created");
        }
        const sourceBinding = yield* getBinding(source);
        expect(yield* getBinding(sibling)).toMatchObject({
          parentChannelId: general.id,
          sourceChannelId: source.id,
          parentSessionId: sourceBinding?.sessionId,
        });
        yield* handle(discord.post(sibling, "explore"));

        const busy = discord.post(source, "busy");
        const turn = yield* Effect.forkChild(handle(busy));
        yield* waitUntil(() => discord.replyTo(busy) !== undefined);
        expect(yield* runCommand(sibling, "summarize")).toBe(
          `<#${source.id}> is busy right now. Try /summarize again once it finishes.`,
        );
        yield* runCommand(source, "stop");
        yield* Fiber.join(turn);

        discord.failNextSend = ({ content }) => content.includes("Summary from");
        expect(yield* runCommand(sibling, "summarize")).toContain("❌");
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toMatch(
          /^<conversation_history>\n<user>\nexplore\n<\/user>\n<assistant>\n/u,
        );
        expect(prompts[0]?.match(/<user>/gu)).toHaveLength(1);

        expect(yield* runCommand(sibling, "summarize")).toBe(`Summary posted to <#${source.id}>.`);
        expect(prompts).toHaveLength(1);
        const posted = discord.botMessages(source).at(-1);
        expect(posted?.content).toBe(`🌿 **Summary from <#${sibling.id}>**\n\nWe picked plan B.`);
        const record = Option.getOrThrow(
          yield* GatewayDb.use((db) => db.getMessageByDiscordId(posted?.id ?? "")),
        );
        const parent = yield* PiDurableService.use((pi) =>
          pi.getSession(sourceBinding?.sessionId ?? ""),
        );
        const summaryEntry = Option.getOrThrow(parent).messages.at(-1);
        expect(record).toMatchObject({
          discordChannelId: source.id,
          sessionId: sourceBinding?.sessionId,
          entryId: summaryEntry?.entryId,
          role: "user",
        });
        expect(summaryEntry?.message).toMatchObject({
          role: "user",
          content: `[Summary from forked thread <#${sibling.id}>]: We picked plan B.`,
        });

        expect(yield* runCommand(sibling, "summarize")).toBe(
          `This fork has already been summarized to <#${source.id}>.`,
        );
        expect(prompts).toHaveLength(1);

        yield* runCommand(source, "new");
        expect(yield* runCommand(sibling, "summarize")).toBe(
          `<#${source.id}> has started a new conversation since this fork, so the summary was not delivered.`,
        );
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);

  it("runs /dream on demand with a reply that keeps the commit and diff stat within 2000 chars", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      const output = {
        memoryMd: "# Memory\n\n- Likes short answers",
        projectsMd: "# Projects",
        environmentMd: "# Environment",
        shortTermMd: "# Short-Term Memory",
        changelog: "- Promoted a preference",
        summary: `Learned a preference. ${"more ".repeat(1000)}`,
      };
      faux.setResponses([echoPrompts, fauxAssistantMessage(JSON.stringify(output))]);

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        yield* handle(discord.post(general, "I like short answers"));

        const reply = yield* runCommand(general, "dream");
        expect(reply.length).toBeLessThanOrEqual(2000);
        expect(reply).toMatch(/^🌙 \*\*Dream run #1 complete\*\*\n\nLearned a preference\./u);
        expect(reply).toMatch(/\*\*Commit:\*\* `[0-9a-f]{12}`\n```\n[^]*MEMORY\.md/u);

        expect(yield* runCommand(general, "dream")).toBe(
          "🌙 Dream run #2: Nothing new to consolidate.",
        );
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);
});
