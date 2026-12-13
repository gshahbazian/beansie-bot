import {
  AttachmentBuilder,
  ChannelType,
  Client,
  DiscordAPIError,
  Events,
  GatewayIntentBits,
  HTTPError,
  MessageFlags,
  Partials,
  RESTJSONErrorCodes,
  Routes,
  Status,
} from "discord.js";
import { Cause, Context, Effect, FiberSet, Layer, Redacted, Schedule, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import type {
  AutocompleteInteraction,
  Channel,
  ChatInputCommandInteraction,
  ClientEvents,
  Interaction,
  Message,
  MessageReaction,
  PartialMessageReaction,
  PartialUser,
  PrivateThreadChannel,
  PublicThreadChannel,
  RESTPostAPIApplicationCommandsJSONBody,
  TextChannel,
  User,
} from "discord.js";

import { AlertsService } from "../alerts.ts";
import { AppConfig } from "../config.ts";
import { errorForLog } from "../logging.ts";
import { DreamService } from "../memory/dream.ts";
import { traced } from "../telemetry.ts";
import { SchedulerService } from "../watchers/scheduler.ts";
import { COMMAND_DEFINITIONS, DiscordCommands } from "./commands.ts";
import { DiscordRouter } from "./router.ts";
import { ScheduledExecutor } from "./scheduled.ts";
import { ChannelSessions } from "./sessions.ts";
import { DiscordError, DiscordTransport } from "./transport.ts";
import type { AutocompleteRequest, CommandRequest } from "./commands.ts";
import type {
  DiscordChannel,
  InboundMessage,
  InboundReaction,
  OutboundFile,
  OutboundMessage,
  SentMessage,
  ThreadOptions,
} from "./transport.ts";

const INTENTS = [
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMessages,
  GatewayIntentBits.MessageContent,
  GatewayIntentBits.GuildMessageReactions,
];

const PARTIALS = [Partials.Message, Partials.Reaction, Partials.User];

const DOWNLOAD_TIMEOUT = "30 seconds";
const NO_MENTIONS = { parse: [], repliedUser: false };
const PAYLOAD_TOO_LARGE = 413;

export class DiscordConfigError extends Schema.TaggedError<DiscordConfigError>()(
  "DiscordConfigError",
  { message: Schema.String },
) {}

export interface DiscordHealth {
  readonly status: "disabled" | "connecting" | "ready" | "disconnected";
  readonly guildId?: string;
  readonly botUserId?: string;
  readonly pingMs?: number;
}

type SupportedChannel = TextChannel | PublicThreadChannel | PrivateThreadChannel;

const isSupportedChannel = (channel: Channel): channel is SupportedChannel =>
  channel.type === ChannelType.GuildText ||
  channel.type === ChannelType.PublicThread ||
  channel.type === ChannelType.PrivateThread;

const toChannel = (channel: Channel): DiscordChannel | null => {
  if (channel.type === ChannelType.GuildText) {
    return { id: channel.id, name: channel.name, type: channel.type, parent: null };
  }
  if (channel.type !== ChannelType.PublicThread && channel.type !== ChannelType.PrivateThread) {
    return null;
  }
  const { id, name, type, parentId, parent } = channel;
  if (parentId === null) {
    return { id, name, type, parent: null };
  }
  const isText = parent?.type === ChannelType.GuildText;
  return { id, name, type, parent: { id: parentId, name: parent?.name ?? null, isText } };
};

const toInboundMessage = (message: Message): InboundMessage => ({
  id: message.id,
  channel: toChannel(message.channel),
  content: message.content,
  createdTimestamp: message.createdTimestamp,
  attachments: message.attachments.map(({ id, name, contentType, size, url }) => ({
    id,
    name,
    contentType,
    size,
    url,
  })),
  author: { id: message.author.id, bot: message.author.bot },
  webhookId: message.webhookId,
  guildId: message.guildId,
  type: message.type,
});

const reactionEmoji = ({ emoji }: MessageReaction | PartialMessageReaction) => {
  const name = emoji.name ?? "an emoji";
  if (emoji.id === null) {
    return name;
  }
  return `:${name}:`;
};

const toInboundReaction = (
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
): InboundReaction => ({
  channelId: reaction.message.channelId,
  messageId: reaction.message.id,
  emoji: reactionEmoji(reaction),
  user: { id: user.id, bot: user.bot === true },
  guildId: reaction.message.guildId,
});

const toSentMessage = ({ id, createdTimestamp }: Message): SentMessage => ({
  id,
  createdTimestamp,
});

const fileBytes = ({ content }: OutboundFile) =>
  typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);

const toMessageOptions = ({ content, files = [] }: OutboundMessage) => ({
  content,
  allowedMentions: NO_MENTIONS,
  files: files.map((file) => new AttachmentBuilder(fileBytes(file), { name: file.name })),
});

const errorReason = (cause: unknown) => {
  if (cause instanceof HTTPError && cause.status === PAYLOAD_TOO_LARGE) {
    return "rejected";
  }
  if (!(cause instanceof DiscordAPIError)) {
    return "request_failed";
  }
  if (cause.code === RESTJSONErrorCodes.ThreadAlreadyCreatedForMessage) {
    return "thread_exists";
  }
  if (
    cause.status === PAYLOAD_TOO_LARGE ||
    cause.code === RESTJSONErrorCodes.RequestEntityTooLarge
  ) {
    return "rejected";
  }
  return cause.status === 403 || cause.status === 404 ? "unavailable" : "request_failed";
};

const request = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new DiscordError({
        operation,
        reason: errorReason(cause),
        message: `Discord ${operation} failed: ${errorForLog(cause)}`,
        cause,
      }),
  });

const unavailable = (operation: string, message: string) =>
  new DiscordError({ operation, reason: "unavailable", message });

const reactionRoute = (channelId: string, messageId: string, emoji: string) =>
  Routes.channelMessageOwnReaction(channelId, messageId, encodeURIComponent(emoji));

const makeTransport = Effect.fnUntraced(function* (client: Client, guildId: string) {
  const http = yield* HttpClient.HttpClient;

  const findChannel = Effect.fnUntraced(function* (operation: string, channelId: string) {
    const channel = yield* request(operation, () => client.channels.fetch(channelId));
    if (channel === null || !isSupportedChannel(channel) || channel.guildId !== guildId) {
      return yield* unavailable(operation, `Channel ${channelId} is not available`);
    }
    return channel;
  });

  const describeChannel = Effect.fnUntraced(function* (operation: string, channel: Channel) {
    const described = toChannel(channel);
    if (described === null) {
      return yield* unavailable(operation, `Channel ${channel.id} is not supported`);
    }
    return described;
  });

  const sendMessage = Effect.fnUntraced(
    function* (channelId: string, payload: OutboundMessage) {
      const channel = yield* findChannel("sendMessage", channelId);
      const options = toMessageOptions(payload);
      const { replyTo } = payload;
      const sent = yield* request("sendMessage", () => {
        if (replyTo === undefined) {
          return channel.send(options);
        }
        const reply = { messageReference: replyTo, failIfNotExists: false };
        return channel.send({ ...options, reply });
      });
      return toSentMessage(sent);
    },
    (effect, channelId) =>
      traced("DiscordTransport.sendMessage", { "discord.channel_id": channelId })(effect),
  );

  const editMessage = Effect.fnUntraced(
    function* (channelId: string, messageId: string, payload: OutboundMessage) {
      const channel = yield* findChannel("editMessage", channelId);
      const edited = yield* request("editMessage", () =>
        channel.messages.edit(messageId, { ...toMessageOptions(payload), attachments: [] }),
      );
      return toSentMessage(edited);
    },
    (effect, channelId, messageId) =>
      traced("DiscordTransport.editMessage", {
        "discord.channel_id": channelId,
        "discord.message_id": messageId,
      })(effect),
  );

  const deleteMessage = Effect.fnUntraced(function* (channelId: string, messageId: string) {
    const channel = yield* findChannel("deleteMessage", channelId);
    yield* request("deleteMessage", () => channel.messages.delete(messageId));
  });

  const fetchMessage = Effect.fnUntraced(function* (channelId: string, messageId: string) {
    const channel = yield* findChannel("fetchMessage", channelId);
    const message = yield* request("fetchMessage", () =>
      channel.messages.fetch({ message: messageId, force: true }),
    );
    return {
      ...toInboundMessage(message),
      channel: yield* describeChannel("fetchMessage", channel),
    };
  });

  const fetchMessagesBefore = Effect.fnUntraced(function* (
    channelId: string,
    beforeMessageId: string,
    limit: number,
  ) {
    const channel = yield* findChannel("fetchMessagesBefore", channelId);
    const messages = yield* request("fetchMessagesBefore", () =>
      channel.messages.fetch({ before: beforeMessageId, limit, cache: false }),
    );
    const described = yield* describeChannel("fetchMessagesBefore", channel);
    return messages.map((message) => ({ ...toInboundMessage(message), channel: described }));
  });

  const fetchChannel = Effect.fnUntraced(function* (channelId: string) {
    const channel = yield* findChannel("fetchChannel", channelId);
    return yield* describeChannel("fetchChannel", channel);
  });

  const createThread = Effect.fnUntraced(function* (
    channelId: string,
    { name, messageId }: ThreadOptions,
  ) {
    const channel = yield* findChannel("createThread", channelId);
    if (channel.type !== ChannelType.GuildText) {
      return yield* unavailable("createThread", `Channel ${channelId} cannot hold threads`);
    }
    const thread = yield* request("createThread", () => {
      if (messageId === undefined) {
        return channel.threads.create({ name, type: ChannelType.PublicThread });
      }
      return channel.threads.create({ name, startMessage: messageId });
    });
    return yield* describeChannel("createThread", thread);
  });

  const addReaction = (channelId: string, messageId: string, emoji: string) =>
    request("addReaction", () => client.rest.put(reactionRoute(channelId, messageId, emoji))).pipe(
      Effect.asVoid,
    );

  const removeReaction = (channelId: string, messageId: string, emoji: string) =>
    request("removeReaction", () =>
      client.rest.delete(reactionRoute(channelId, messageId, emoji)),
    ).pipe(Effect.asVoid);

  const sendTyping = (channelId: string) =>
    request("sendTyping", () => client.rest.post(Routes.channelTyping(channelId))).pipe(
      Effect.asVoid,
    );

  const downloadAttachment = (url: string) =>
    http.get(url).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.arrayBuffer),
      Effect.map((buffer) => new Uint8Array(buffer)),
      Effect.timeout(DOWNLOAD_TIMEOUT),
      Effect.mapError(
        (cause) =>
          new DiscordError({
            operation: "downloadAttachment",
            reason: "request_failed",
            message: "Could not download an attachment",
            cause,
          }),
      ),
    );

  const registerCommands = Effect.fnUntraced(function* (
    commands: ReadonlyArray<RESTPostAPIApplicationCommandsJSONBody>,
  ) {
    const applicationId = client.application?.id;
    if (applicationId === undefined) {
      return yield* unavailable("registerCommands", "The Discord application is not ready");
    }
    yield* request("registerCommands", () =>
      client.rest.put(Routes.applicationGuildCommands(applicationId, guildId), { body: commands }),
    );
  });

  return {
    sendMessage,
    editMessage,
    deleteMessage,
    fetchMessage,
    fetchMessagesBefore,
    fetchChannel,
    createThread,
    addReaction,
    removeReaction,
    sendTyping,
    downloadAttachment,
    registerCommands,
    botUserId: Effect.sync(() => client.user?.id),
    pingMs: Effect.sync(() => shardPing(client)),
  };
});

const shardPing = (client: Client) => {
  const ping = client.ws.shards.first()?.ping;
  return ping === undefined || ping < 0 ? undefined : ping;
};

const shardHealth = (client: Client) => {
  const status = client.ws.shards.first()?.status;
  if (status === Status.Ready) {
    return "ready";
  }
  return status === Status.Disconnected ? "disconnected" : "connecting";
};

const toCommandRequest = (interaction: ChatInputCommandInteraction): CommandRequest => ({
  name: interaction.commandName,
  subcommand: interaction.options.getSubcommand(false),
  guildId: interaction.guildId,
  userId: interaction.user.id,
  channelId: interaction.channelId,
  getOption: (name) => interaction.options.getString(name),
  getIntegerOption: (name) => interaction.options.getInteger(name),
  getBooleanOption: (name) => interaction.options.getBoolean(name),
  replyPrivately: (content) =>
    request("reply", () => interaction.reply({ content, flags: MessageFlags.Ephemeral })).pipe(
      Effect.asVoid,
    ),
  deferReply: ({ ephemeral }) =>
    request("deferReply", () =>
      interaction.deferReply(ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
    ).pipe(Effect.asVoid),
  editReply: (content) =>
    request("editReply", () =>
      interaction.editReply({ content, allowedMentions: NO_MENTIONS }),
    ).pipe(Effect.asVoid),
});

const toAutocompleteRequest = (interaction: AutocompleteInteraction): AutocompleteRequest => {
  const focused = interaction.options.getFocused(true);
  return {
    commandName: interaction.commandName,
    focusedOption: focused.name,
    guildId: interaction.guildId,
    userId: interaction.user.id,
    query: String(focused.value),
    respond: (choices) =>
      request("autocomplete", () =>
        interaction.respond(choices.map(({ name, value }) => ({ name, value }))),
      ),
  };
};

const connect = Effect.fnUntraced(function* (botToken: Redacted.Redacted, guildId: string) {
  const { discord } = yield* AppConfig;
  if (discord.allowedUserIds.length === 0) {
    yield* Effect.logWarning(
      "ALLOWED_USER_IDS is empty: every Discord message and command will be rejected",
    );
  }

  const client = yield* Effect.acquireRelease(
    Effect.sync(() => new Client({ intents: INTENTS, partials: PARTIALS })),
    (opened) => request("destroy", () => opened.destroy()).pipe(Effect.ignore),
  );
  const transport = yield* makeTransport(client, guildId);
  const services = yield* Layer.build(
    Layer.mergeAll(DiscordCommands.layer, ScheduledExecutor.layer).pipe(
      Layer.provideMerge(DiscordRouter.layer),
      Layer.provideMerge(ChannelSessions.layer),
      Layer.provide(Layer.succeed(DiscordTransport, transport)),
    ),
  );
  const router = Context.get(services, DiscordRouter);
  const commands = Context.get(services, DiscordCommands);
  const sessions = Context.get(services, ChannelSessions);
  const alerts = yield* AlertsService;
  const dream = yield* DreamService;
  const scheduler = yield* SchedulerService;
  const executor = Context.get(services, ScheduledExecutor);
  const runFork = yield* FiberSet.makeRuntime();
  yield* Effect.addFinalizer(() => scheduler.detachExecutor);

  const tryStartScheduler = Effect.gen(function* () {
    const isReconciled = yield* scheduler.reconcileStartup;
    const isRecovered = yield* router.recoverTurns;
    if (!isReconciled || !isRecovered) {
      yield* Effect.logError("Scheduled jobs stay paused until startup recovery succeeds");
      return false;
    }
    yield* scheduler.attachExecutor(executor);
    return true;
  });

  const startScheduler = tryStartScheduler.pipe(
    Effect.repeat({
      schedule: Schedule.spaced("5 seconds"),
      until: (started) => started,
    }),
    Effect.asVoid,
  );

  const listen = <Event extends keyof ClientEvents>(
    event: Event,
    handle: (...args: ClientEvents[Event]) => Effect.Effect<void>,
  ) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (...args: ClientEvents[Event]) => {
          const handler = Effect.suspend(() => handle(...args)).pipe(
            Effect.catchCause((cause) =>
              Effect.logError(`Discord ${event} handler crashed`, errorForLog(Cause.squash(cause))),
            ),
          );
          runFork(handler);
        };
        client.on(event, listener);
        return listener;
      }),
      (listener) => Effect.sync(() => client.off(event, listener)),
    );

  const registerCommands = transport
    .registerCommands(COMMAND_DEFINITIONS)
    .pipe(
      Effect.catch((error) =>
        Effect.logError("Could not register slash commands", errorForLog(error)),
      ),
    );

  const handleInteraction = (interaction: Interaction) => {
    if (interaction.isChatInputCommand()) {
      return commands.handleCommand(toCommandRequest(interaction));
    }
    if (interaction.isAutocomplete()) {
      return commands.handleAutocomplete(toAutocompleteRequest(interaction));
    }
    return Effect.void;
  };

  const isGuildShard = (shardId: number) =>
    shardId === (client.guilds.cache.get(guildId)?.shardId ?? 0);

  const whenGuildShard = (shardId: number, effect: Effect.Effect<void>) =>
    isGuildShard(shardId) ? effect : Effect.void;

  const reconnected = Effect.andThen(
    alerts.reconnected(transport.sendMessage),
    router.setConnection("connected"),
  );

  yield* listen(Events.ClientReady, () =>
    alerts.connected(transport.sendMessage).pipe(
      Effect.catchCause(() => Effect.logWarning("Could not prepare the startup notice")),
      Effect.andThen(Effect.logInfo("Discord ready")),
      Effect.andThen(router.setConnection("connected")),
      Effect.andThen(dream.attachSender(transport.sendMessage)),
      Effect.andThen(
        Effect.all([registerCommands, startScheduler], { concurrency: "unbounded", discard: true }),
      ),
    ),
  );
  yield* listen(Events.MessageCreate, (message) => router.handleMessage(toInboundMessage(message)));
  yield* listen(Events.MessageReactionAdd, (reaction, user) =>
    router.handleReaction(toInboundReaction(reaction, user)),
  );
  yield* listen(Events.InteractionCreate, handleInteraction);
  yield* listen(Events.Error, (error) =>
    Effect.logError("Discord client error", errorForLog(error)),
  );
  yield* listen(Events.ShardError, (error) =>
    Effect.logError("Discord connection error", errorForLog(error)),
  );
  yield* listen(Events.ShardDisconnect, ({ code }, shardId) =>
    whenGuildShard(shardId, alerts.reconnecting).pipe(
      Effect.andThen(Effect.logError("Discord disconnected", { code })),
    ),
  );
  yield* listen(Events.ShardReconnecting, (shardId) =>
    whenGuildShard(
      shardId,
      Effect.andThen(alerts.reconnecting, router.setConnection("reconnecting")),
    ).pipe(Effect.andThen(Effect.logWarning("Discord reconnecting"))),
  );
  yield* listen(Events.ShardReady, (shardId) =>
    Effect.logInfo("Discord shard ready").pipe(
      Effect.andThen(whenGuildShard(shardId, reconnected)),
    ),
  );
  yield* listen(Events.ShardResume, (shardId, replayedEvents) =>
    Effect.logInfo("Discord resumed", { replayedEvents }).pipe(
      Effect.andThen(whenGuildShard(shardId, reconnected)),
    ),
  );

  let hasLoginFailed = false;
  yield* request("login", () => client.login(Redacted.value(botToken))).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        hasLoginFailed = true;
      }).pipe(Effect.andThen(Effect.logError("Could not log in to Discord", errorForLog(error)))),
    ),
    Effect.forkScoped,
  );

  const getHealth = Effect.sync((): DiscordHealth => {
    const botUserId = client.user?.id;
    const pingMs = shardPing(client);
    return {
      status: hasLoginFailed ? "disconnected" : shardHealth(client),
      guildId,
      ...(botUserId !== undefined && { botUserId }),
      ...(pingMs !== undefined && { pingMs }),
    };
  });

  return {
    getHealth: () => getHealth,
    sendChannelMessage: transport.sendMessage,
    createThread: transport.createThread,
    withChannelLock: sessions.withLock,
  };
});

const disabled = (operation: string) =>
  Effect.fail(
    new DiscordError({ operation, reason: "disabled", message: "Discord is not configured" }),
  );

const disabledService = Effect.gen(function* () {
  yield* Effect.logInfo("Discord disabled: DISCORD_BOT_TOKEN not configured");
  return {
    getHealth: () => Effect.succeed({ status: "disabled" as const }),
    sendChannelMessage: () => disabled("sendMessage"),
    createThread: () => disabled("createThread"),
    withChannelLock: <A, E, R>(_channelId: string, effect: Effect.Effect<A, E, R>) => effect,
  };
});

const makeDiscordService = Effect.gen(function* () {
  const { botToken, guildId } = (yield* AppConfig).discord;
  if (botToken === undefined) {
    return yield* disabledService;
  }
  if (guildId === undefined) {
    return yield* new DiscordConfigError({
      message: "DISCORD_GUILD_ID is required when DISCORD_BOT_TOKEN is set",
    });
  }
  return yield* connect(botToken, guildId);
});

export class DiscordService extends Context.Service<
  DiscordService,
  {
    readonly getHealth: () => Effect.Effect<DiscordHealth>;
    readonly sendChannelMessage: (
      channelId: string,
      payload: OutboundMessage,
    ) => Effect.Effect<SentMessage, DiscordError>;
    readonly createThread: (
      channelId: string,
      options: ThreadOptions,
    ) => Effect.Effect<DiscordChannel, DiscordError>;
    readonly withChannelLock: <A, E, R>(
      channelId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("@beansie/server/discord/DiscordService") {
  static readonly layer = Layer.effect(DiscordService, makeDiscordService).pipe(
    Layer.provide(FetchHttpClient.layer),
  );
}
