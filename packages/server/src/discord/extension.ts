import { defineExtension, section } from "@earendil-works/pi-durable";

import { getPrompt } from "../prompts.ts";

const REPLIES = getPrompt("discord/replies");

export const discordExtension = defineExtension({
  name: "discord",
  sections: [section("discord-replies", () => REPLIES)],
});
