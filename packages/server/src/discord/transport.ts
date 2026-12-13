import { Context, Schema } from "effect";
import type { ChannelType, MessageType, RESTPostAPIApplicationCommandsJSONBody } from "discord.js";
import type { Effect } from "effect";

export class DiscordError extends Schema.TaggedError<DiscordError>()("DiscordError", {
  operation: Schema.String,
  reason: Schema.Literals([
    "disabled",
    "unavailable",
    "thread_exists",
    "rejected",
    "request_failed",
  ]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const isUnavailable = (error: unknown): error is DiscordError =>
  error instanceof DiscordError && error.reason === "unavailable";

export class RequestRejected extends Schema.TaggedError<RequestRejected>()("RequestRejected", {
  message: Schema.String,
}) {}

export interface DiscordChannel {
  readonly id: string;
  readonly name: string;
  readonly type: ChannelType.GuildText | ChannelType.PublicThread | ChannelType.PrivateThread;
  readonly parent: {
    readonly id: string;
    readonly name: string | null;
    readonly isText: boolean;
  } | null;
}

export interface DiscordAttachment {
  readonly id: string;
  readonly name: string;
  readonly contentType: string | null;
  readonly size: number;
  readonly url: string;
}

export interface TurnMessage {
  readonly id: string;
  readonly channel: DiscordChannel;
  readonly content: string;
  readonly createdTimestamp: number;
  readonly attachments: ReadonlyArray<DiscordAttachment>;
}

export interface InboundMessage extends Omit<TurnMessage, "channel"> {
  readonly channel: DiscordChannel | null;
  readonly author: { readonly id: string; readonly bot: boolean };
  readonly webhookId: string | null;
  readonly guildId: string | null;
  readonly type: MessageType;
}

export interface InboundReaction {
  readonly channelId: string;
  readonly messageId: string;
  readonly emoji: string;
  readonly user: { readonly id: string; readonly bot: boolean };
  readonly guildId: string | null;
}

export interface FetchedMessage extends InboundMessage {
  readonly channel: DiscordChannel;
}

export interface OutboundFile {
  readonly name: string;
  readonly content: string | Uint8Array;
}

export interface OutboundMessage {
  readonly content: string;
  readonly replyTo?: string;
  readonly files?: ReadonlyArray<OutboundFile>;
}

export interface SentMessage {
  readonly id: string;
  readonly createdTimestamp: number;
}

export interface ThreadOptions {
  readonly name: string;
  readonly messageId?: string;
}

export class DiscordTransport extends Context.Service<
  DiscordTransport,
  {
    readonly sendMessage: (
      channelId: string,
      payload: OutboundMessage,
    ) => Effect.Effect<SentMessage, DiscordError>;
    readonly editMessage: (
      channelId: string,
      messageId: string,
      payload: OutboundMessage,
    ) => Effect.Effect<SentMessage, DiscordError>;
    readonly deleteMessage: (
      channelId: string,
      messageId: string,
    ) => Effect.Effect<void, DiscordError>;
    readonly fetchMessage: (
      channelId: string,
      messageId: string,
    ) => Effect.Effect<FetchedMessage, DiscordError>;
    readonly fetchMessagesBefore: (
      channelId: string,
      beforeMessageId: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<FetchedMessage>, DiscordError>;
    readonly fetchChannel: (channelId: string) => Effect.Effect<DiscordChannel, DiscordError>;
    readonly createThread: (
      channelId: string,
      options: ThreadOptions,
    ) => Effect.Effect<DiscordChannel, DiscordError>;
    readonly addReaction: (
      channelId: string,
      messageId: string,
      emoji: string,
    ) => Effect.Effect<void, DiscordError>;
    readonly removeReaction: (
      channelId: string,
      messageId: string,
      emoji: string,
    ) => Effect.Effect<void, DiscordError>;
    readonly sendTyping: (channelId: string) => Effect.Effect<void, DiscordError>;
    readonly downloadAttachment: (url: string) => Effect.Effect<Uint8Array, DiscordError>;
    readonly registerCommands: (
      commands: ReadonlyArray<RESTPostAPIApplicationCommandsJSONBody>,
    ) => Effect.Effect<void, DiscordError>;
    readonly botUserId: Effect.Effect<string | undefined>;
    readonly pingMs: Effect.Effect<number | undefined>;
  }
>()("@beansie/server/discord/DiscordTransport") {}
