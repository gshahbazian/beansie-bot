import { MessageType } from "discord.js";

import type { InboundMessage, InboundReaction } from "./transport.ts";

export interface AccessPolicy {
  readonly guildId: string | undefined;
  readonly allowedUserIds: ReadonlySet<string>;
}

export type InteractionAccess = "allowed" | "unauthorized" | "ignored";

const isEmptyMessage = (message: InboundMessage) =>
  message.content.trim() === "" && message.attachments.length === 0;

export const isAllowedMessage = (policy: AccessPolicy, message: InboundMessage) => {
  if (message.author.bot || message.webhookId !== null) {
    return false;
  }
  if (message.type !== MessageType.Default && message.type !== MessageType.Reply) {
    return false;
  }
  if (policy.guildId === undefined || message.guildId !== policy.guildId) {
    return false;
  }
  return policy.allowedUserIds.has(message.author.id) && !isEmptyMessage(message);
};

export const isAllowedReaction = (policy: AccessPolicy, reaction: InboundReaction) => {
  if (reaction.user.bot) {
    return false;
  }
  if (policy.guildId === undefined || reaction.guildId !== policy.guildId) {
    return false;
  }
  return policy.allowedUserIds.has(reaction.user.id);
};

export const checkInteraction = (
  policy: AccessPolicy,
  interaction: { readonly guildId: string | null; readonly userId: string },
): InteractionAccess => {
  if (policy.guildId === undefined || interaction.guildId !== policy.guildId) {
    return "ignored";
  }
  return policy.allowedUserIds.has(interaction.userId) ? "allowed" : "unauthorized";
};
