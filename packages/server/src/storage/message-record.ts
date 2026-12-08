import { Schema } from "effect";

import { DiscordId } from "../discord-id.ts";

export const MessageRecord = Schema.Struct({
  discordMessageId: DiscordId,
  discordChannelId: DiscordId,
  sessionId: Schema.NonEmptyString,
  entryId: Schema.NonEmptyString,
  role: Schema.Literals(["user", "assistant"]),
  contentText: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
});

export type MessageRecord = typeof MessageRecord.Type;
