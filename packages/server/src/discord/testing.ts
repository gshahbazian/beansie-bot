import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { NodeServices } from "@effect/platform-node";
import { ChannelType, MessageType, SnowflakeUtil } from "discord.js";
import { ConfigProvider, Effect, FileSystem, Layer, Logger, Option, Schedule } from "effect";

import { BeansieMcpService } from "../mcp/service.ts";
import { BrowseService } from "../browse/client.ts";
import { AppConfig } from "../config.ts";
import { DreamService } from "../memory/dream.ts";
import { MemoryStore } from "../memory/store.ts";
import { CliStatusBus } from "../runtime/cli-providers/status.ts";
import { HostEnvironment } from "../runtime/host-env.ts";
import { BackendRouter } from "../runtime/models.ts";
import { PiDurableService } from "../runtime/pi-durable.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import { Transcripts } from "../storage/transcripts.ts";
import { T3CodeService } from "../t3/client.ts";
import { SchedulerService } from "../watchers/scheduler.ts";
import { DiscordCommands } from "./commands.ts";
import { DiscordRouter } from "./router.ts";
import { ScheduledExecutor } from "./scheduled.ts";
import { ChannelSessions } from "./sessions.ts";
import { DiscordError, DiscordTransport } from "./transport.ts";
import type { Message } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { Path, Scope } from "effect";
import type { AutocompleteChoice, CommandRequest } from "./commands.ts";
import type {
  DiscordChannel,
  InboundMessage,
  InboundReaction,
  OutboundFile,
  OutboundMessage,
} from "./transport.ts";

export const GUILD = "100000000000000001";
export const OWNER = "100000000000000002";
export const STRANGER = "100000000000000003";
export const BOT = "100000000000000004";

interface StoredMessage extends InboundMessage {
  readonly channel: DiscordChannel;
  content: string;
  replyTo: string | undefined;
  readonly edits: Array<string>;
  readonly files: Array<OutboundFile["content"]>;
  readonly reactions: Set<string>;
  readonly reactionLog: Array<string>;
}

const unavailable = (operation: string) =>
  new DiscordError({ operation, reason: "unavailable", message: `${operation}: not found` });

export class FakeDiscord {
  readonly channels = new Map<string, DiscordChannel>();
  readonly messages = new Map<string, StoredMessage>();
  readonly downloads = new Map<string, Uint8Array>();
  readonly deleted: Array<string> = [];
  failNextSend: ((payload: OutboundMessage) => boolean) | undefined;
  rejectReplies: DiscordError["reason"] | undefined;
  rejectSends: DiscordError["reason"] | undefined;
  failNextHistoryFetch = false;
  rejectImageUploads = false;
  historyFetches = 0;
  #lastId = SnowflakeUtil.generate();

  nextId() {
    this.#lastId += 1n;
    return String(this.#lastId);
  }

  addChannel(name: string, id = this.nextId()) {
    const channel: DiscordChannel = {
      id,
      name,
      type: ChannelType.GuildText,
      parent: null,
    };
    this.channels.set(channel.id, channel);
    return channel;
  }

  addThread(
    parent: DiscordChannel,
    { id = this.nextId(), name = "thread", isPrivate = false } = {},
  ) {
    const thread: DiscordChannel = {
      id,
      name,
      type: isPrivate ? ChannelType.PrivateThread : ChannelType.PublicThread,
      parent: { id: parent.id, name: parent.name, isText: true },
    };
    this.channels.set(thread.id, thread);
    return thread;
  }

  post(channel: DiscordChannel, content: string, overrides: Partial<InboundMessage> = {}) {
    const id = this.nextId();
    const message: StoredMessage = {
      id,
      content,
      createdTimestamp: SnowflakeUtil.timestampFrom(id),
      attachments: [],
      author: { id: OWNER, bot: false },
      webhookId: null,
      guildId: GUILD,
      type: MessageType.Default,
      ...overrides,
      channel,
      replyTo: undefined,
      edits: [],
      files: [],
      reactions: new Set(),
      reactionLog: [],
    };
    this.messages.set(id, message);
    return message;
  }

  send(channel: DiscordChannel, { content, replyTo, files = [] }: OutboundMessage) {
    const message = this.post(channel, content, { author: { id: BOT, bot: true } });
    message.replyTo = replyTo;
    message.files.push(...files.map((file) => file.content));
    return message;
  }

  botMessages(channel: DiscordChannel) {
    return [...this.messages.values()].filter(
      (message) => message.channel.id === channel.id && message.author.bot,
    );
  }

  replyTo(message: { readonly id: string }) {
    return [...this.messages.values()].find(({ replyTo }) => replyTo === message.id);
  }

  readonly #channel = (operation: string, channelId: string) =>
    Effect.suspend(() => {
      const channel = this.channels.get(channelId);
      return channel === undefined ? unavailable(operation) : Effect.succeed(channel);
    });

  readonly #message = (operation: string, messageId: string) =>
    Effect.suspend(() => {
      const message = this.messages.get(messageId);
      return message === undefined ? unavailable(operation) : Effect.succeed(message);
    });

  readonly #history = (channelId: string, beforeMessageId: string, limit: number) =>
    Effect.suspend(() => {
      this.historyFetches += 1;
      if (this.failNextHistoryFetch) {
        this.failNextHistoryFetch = false;
        return new DiscordError({
          operation: "fetchMessagesBefore",
          reason: "request_failed",
          message: "Discord history is briefly unreachable",
        });
      }
      const history = [...this.messages.values()]
        .filter((message) => message.channel.id === channelId)
        .filter((message) => BigInt(message.id) < BigInt(beforeMessageId))
        .toReversed()
        .slice(0, limit);
      return Effect.succeed(history);
    });

  readonly #maybeRejectImages = ({ files = [] }: OutboundMessage) =>
    Effect.suspend(() => {
      const hasImages = files.some((file) => typeof file.content !== "string");
      if (!this.rejectImageUploads || !hasImages) {
        return Effect.void;
      }
      return new DiscordError({
        operation: "sendMessage",
        reason: "rejected",
        message: "Request entity too large",
      });
    });

  readonly #maybeFailSend = (payload: OutboundMessage) =>
    Effect.suspend(() => {
      if (this.rejectSends !== undefined) {
        return new DiscordError({
          operation: "sendMessage",
          reason: this.rejectSends,
          message: "Discord rejected the message",
        });
      }
      if (payload.replyTo !== undefined && this.rejectReplies !== undefined) {
        return new DiscordError({
          operation: "sendMessage",
          reason: this.rejectReplies,
          message: "Discord rejected the reply",
        });
      }
      if (this.failNextSend?.(payload) !== true) {
        return Effect.void;
      }
      this.failNextSend = undefined;
      return new DiscordError({
        operation: "sendMessage",
        reason: "request_failed",
        message: "Discord is briefly unreachable",
      });
    });

  readonly #startThread = (parent: DiscordChannel, name: string, messageId?: string) => {
    if (messageId === undefined) {
      return Effect.sync(() => this.addThread(parent, { name }));
    }
    if (this.channels.has(messageId)) {
      return new DiscordError({
        operation: "createThread",
        reason: "thread_exists",
        message: "That message already has a thread",
      });
    }
    return this.#message("createThread", messageId).pipe(
      Effect.map(({ id }) => this.addThread(parent, { id, name })),
    );
  };

  readonly layer = Layer.succeed(DiscordTransport, {
    sendMessage: (channelId, payload) =>
      this.#channel("sendMessage", channelId).pipe(
        Effect.tap(() => this.#maybeRejectImages(payload)),
        Effect.tap(() => this.#maybeFailSend(payload)),
        Effect.map((channel) => this.send(channel, payload)),
      ),
    editMessage: (_channelId, messageId, payload) =>
      this.#maybeRejectImages(payload).pipe(
        Effect.andThen(this.#message("editMessage", messageId)),
        Effect.map((message) => {
          const { content, files = [] } = payload;
          message.content = content;
          message.edits.push(content);
          message.files.splice(0, Infinity, ...files.map((file) => file.content));
          return message;
        }),
      ),
    deleteMessage: (_channelId, messageId) =>
      this.#message("deleteMessage", messageId).pipe(
        Effect.tap(({ content }) => Effect.sync(() => this.deleted.push(content))),
        Effect.tap(({ id }) => Effect.sync(() => this.messages.delete(id))),
        Effect.asVoid,
      ),
    fetchMessage: (_channelId, messageId) => this.#message("fetchMessage", messageId),
    fetchMessagesBefore: (channelId, beforeMessageId, limit) =>
      this.#history(channelId, beforeMessageId, limit),
    fetchChannel: (channelId) => this.#channel("fetchChannel", channelId),
    createThread: (channelId, { name, messageId }) =>
      this.#channel("createThread", channelId).pipe(
        Effect.flatMap((parent) => this.#startThread(parent, name, messageId)),
      ),
    addReaction: (_channelId, messageId, emoji) =>
      this.#message("addReaction", messageId).pipe(
        Effect.tap((message) => Effect.sync(() => message.reactions.add(emoji))),
        Effect.tap((message) => Effect.sync(() => message.reactionLog.push(emoji))),
        Effect.asVoid,
      ),
    removeReaction: (_channelId, messageId, emoji) =>
      this.#message("removeReaction", messageId).pipe(
        Effect.map((message) => message.reactions.delete(emoji)),
        Effect.asVoid,
      ),
    sendTyping: () => Effect.void,
    downloadAttachment: (url) =>
      Effect.suspend(() => {
        const bytes = this.downloads.get(url);
        return bytes === undefined ? unavailable("downloadAttachment") : Effect.succeed(bytes);
      }),
    registerCommands: () => Effect.void,
    botUserId: Effect.succeed(BOT),
    pingMs: Effect.succeed(42),
  });
}

export const setupDiscord = Effect.fnUntraced(function* (
  env: Record<string, string> = {},
  browse: Layer.Layer<
    BrowseService,
    never,
    FileSystem.FileSystem | Path.Path
  > = BrowseService.layerDisabled,
  mcp: Layer.Layer<
    BeansieMcpService,
    never,
    MemoryStore | GatewayDb | T3CodeService | SchedulerService | BrowseService
  > = BeansieMcpService.layerDisabled,
) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(
    `${baseDir}/config.yaml`,
    `dataDir: ./data
discord:
  guildId: "${GUILD}"
  allowedUserIds: ["${OWNER}"]
models:
  default: faux/small
  dream: faux/large
  channels:
    research: faux/large
`,
  );

  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "small" }, { id: "large" }],
    tokensPerSecond: 400,
  });
  const models = createModels();
  models.setProvider(faux.provider);

  const discord = new FakeDiscord();
  const layer = Layer.mergeAll(DiscordCommands.layer, ScheduledExecutor.layer).pipe(
    Layer.provideMerge(DiscordRouter.layer),
    Layer.provideMerge(ChannelSessions.layer),
    Layer.provideMerge(discord.layer),
    Layer.provideMerge(DreamService.layer),
    Layer.provideMerge(PiDurableService.layer),
    Layer.provideMerge(mcp),
    Layer.provideMerge(SchedulerService.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        GatewayDb.layer,
        Transcripts.layer,
        MemoryStore.layer,
        T3CodeService.layer,
        browse,
      ),
    ),
    Layer.provideMerge(BackendRouter.layerModels(models)),
    Layer.provideMerge(Layer.mergeAll(CliStatusBus.layer, HostEnvironment.layerFrom(baseDir))),
    Layer.provide(AppConfig.layerFrom(baseDir, "config.yaml")),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
  );
  return { baseDir, discord, faux, models, layer };
});

export const runVisibleCommand = Effect.fnUntraced(function* (
  channel: DiscordChannel,
  name: string,
  options: Readonly<Record<string, string>> = {},
  userId: string = OWNER,
) {
  const commands = yield* DiscordCommands;
  const [command = name, subcommand = null] = name.split(" ");
  const replies: Array<string> = [];
  let ephemeral: boolean | undefined;
  const addReply = (content: string) =>
    Effect.sync(() => {
      replies.push(content);
    });
  const request: CommandRequest = {
    name: command,
    subcommand,
    guildId: GUILD,
    userId,
    channelId: channel.id,
    getOption: (option) => options[option] ?? null,
    getIntegerOption: (option) => {
      const value = options[option];
      return value === undefined ? null : Number.parseInt(value, 10);
    },
    getBooleanOption: (option) => {
      const value = options[option];
      return value === undefined ? null : value === "true";
    },
    replyPrivately: addReply,
    deferReply: (defer) =>
      Effect.sync(() => {
        ephemeral = defer.ephemeral;
      }),
    editReply: addReply,
  };
  yield* commands.handleCommand(request);
  return { reply: replies.join("\n"), ephemeral };
});

export const runAutocomplete = Effect.fnUntraced(function* (
  commandName: string,
  focusedOption: string,
  query: string,
) {
  const commands = yield* DiscordCommands;
  const choices: Array<AutocompleteChoice> = [];
  yield* commands.handleAutocomplete({
    commandName,
    focusedOption,
    guildId: GUILD,
    userId: OWNER,
    query,
    respond: (offered) =>
      Effect.sync(() => {
        choices.push(...offered);
      }),
  });
  return choices;
});

export const runCommand = (
  channel: DiscordChannel,
  name: string,
  options: Readonly<Record<string, string>> = {},
  userId: string = OWNER,
) => runVisibleCommand(channel, name, options, userId).pipe(Effect.map(({ reply }) => reply));

export const waitUntil = (isReady: () => boolean) =>
  Effect.sync(isReady).pipe(
    Effect.repeat({ until: (ready) => ready, schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("10 seconds"),
  );

const messageText = (message: Message) => {
  if (message.role === "system") {
    return [];
  }
  if (typeof message.content === "string") {
    return [message.content];
  }
  return message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
};

export const echoPrompts: FauxResponseFactory = ({ messages }, _options, _state, model) => {
  const prompts = messages.filter(({ role }) => role === "user").flatMap(messageText);
  return fauxAssistantMessage(`${model.id} heard [${prompts.join(" | ")}]`);
};

const PARAGRAPH = "word ".repeat(40).trim();

export const longAnswer = (length: number) =>
  fauxAssistantMessage(
    Array.from({ length: Math.ceil(length / (PARAGRAPH.length + 2)) }, () => PARAGRAPH).join(
      "\n\n",
    ),
  );

export const handle = (message: InboundMessage) =>
  Effect.flatMap(DiscordRouter, (router) => router.handleMessage(message));

export const reactTo = (
  message: InboundMessage & { readonly channel: DiscordChannel },
  emoji: string,
  overrides: Partial<InboundReaction> = {},
) =>
  Effect.flatMap(DiscordRouter, (router) =>
    router.handleReaction({
      channelId: message.channel.id,
      messageId: message.id,
      emoji,
      user: { id: OWNER, bot: false },
      guildId: GUILD,
      ...overrides,
    }),
  );

export const recoverTurns = Effect.flatMap(DiscordRouter, (router) => router.recoverTurns);

export const getBinding = (channel: DiscordChannel) =>
  Effect.flatMap(GatewayDb, (db) => db.getChannelSession(channel.id)).pipe(
    Effect.map(Option.getOrUndefined),
  );

export const runScoped = <A, E>(
  effect: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>,
) =>
  Effect.runPromise(
    effect.pipe(Effect.scoped, Effect.provide([NodeServices.layer, Logger.layer([])])),
  );
