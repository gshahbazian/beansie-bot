import { defineExtension, section } from "@earendil-works/pi-durable";
import { Effect, Option } from "effect";

import { getPrompt, renderPrompt } from "../prompts.ts";
import { GatewayDb } from "../storage/gateway-db.ts";

const REPLIES = getPrompt("discord/replies");

export const discordExtension = Effect.gen(function* () {
  const db = yield* GatewayDb;
  const runPromise = Effect.runPromiseWith(yield* Effect.context());
  const thread = section("discord-thread", async ({ conversationId }) => {
    const binding = await runPromise(db.findChannelBySession(String(conversationId)));
    if (Option.isNone(binding) || binding.value.parentChannelId === null) {
      return undefined;
    }
    return renderPrompt("discord/thread", { threadId: binding.value.discordChannelId });
  });
  return defineExtension({
    name: "discord",
    sections: [section("discord-replies", () => REPLIES), thread],
  });
});
