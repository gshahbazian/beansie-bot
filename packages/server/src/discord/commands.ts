import { ChannelType, channelMention, messageLink, SlashCommandBuilder } from "discord.js";
import { Array, Context, Duration, Effect, Layer, Option, Schema } from "effect";
import type { SlashCommandStringOption } from "discord.js";

import { AppConfig } from "../config.ts";
import { DiscordId } from "../discord-id.ts";
import { errorForLog } from "../logging.ts";
import { HostEnvironment } from "../runtime/host-env.ts";
import { BackendRouter, formatModelId } from "../runtime/models.ts";
import { PiDurableService } from "../runtime/pi-durable.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import { checkInteraction } from "./access.ts";
import {
  formatErrorNotice,
  formatThreadName,
  MAX_MESSAGE_LENGTH,
  MAX_THREAD_NAME_LENGTH,
} from "./format.ts";
import { DiscordRouter } from "./router.ts";
import { ChannelSessions, STILL_WORKING } from "./sessions.ts";
import { DiscordTransport, RequestRejected } from "./transport.ts";
import type { MessageRecord } from "../storage/message-record.ts";
import type { PreparedFork } from "./sessions.ts";
import type { DiscordChannel, DiscordError } from "./transport.ts";

const DEFAULT_MODEL = "default";
const MAX_CHOICES = 25;
const MAX_CHOICE_LENGTH = 100;
const MAX_DISCORD_ID_LENGTH = 19;
const UNAUTHORIZED = "Not authorized.";

const PUBLIC_COMMANDS = new Set(["new", "model"]);

const isDiscordId = Schema.is(DiscordId);

export interface CommandRequest {
  readonly name: string;
  readonly guildId: string | null;
  readonly userId: string;
  readonly channelId: string;
  readonly getOption: (name: string) => string | null;
  readonly replyPrivately: (content: string) => Effect.Effect<void, DiscordError>;
  readonly deferReply: (options: {
    readonly ephemeral: boolean;
  }) => Effect.Effect<void, DiscordError>;
  readonly editReply: (content: string) => Effect.Effect<void, DiscordError>;
}

export interface AutocompleteRequest {
  readonly commandName: string;
  readonly guildId: string | null;
  readonly userId: string;
  readonly query: string;
  readonly respond: (choices: ReadonlyArray<string>) => Effect.Effect<void, DiscordError>;
}

const nameOption = (option: SlashCommandStringOption) =>
  option
    .setName("name")
    .setDescription("Name of the new thread")
    .setMaxLength(MAX_THREAD_NAME_LENGTH);

const modelOption = (option: SlashCommandStringOption) =>
  option
    .setName("model")
    .setDescription('Model ID, such as "anthropic/claude-opus-5-5"')
    .setAutocomplete(true);

export const COMMAND_DEFINITIONS = [
  new SlashCommandBuilder()
    .setName("fork")
    .setDescription("Branch this conversation into a new thread")
    .addStringOption(nameOption)
    .addStringOption((option) =>
      option
        .setName("message_id")
        .setDescription("Message to fork from (defaults to the latest)")
        .setMaxLength(MAX_DISCORD_ID_LENGTH),
    )
    .addStringOption((option) =>
      option
        .setName("prompt")
        .setDescription("First message to send in the fork")
        .setMaxLength(MAX_MESSAGE_LENGTH),
    ),
  new SlashCommandBuilder()
    .setName("new")
    .setDescription("Start a fresh conversation here, or in a new thread when named")
    .addStringOption(nameOption)
    .addStringOption(modelOption),
  new SlashCommandBuilder()
    .setName("model")
    .setDescription("Show or change the model used here")
    .addStringOption(modelOption),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Stop the current turn and withdraw queued messages"),
  new SlashCommandBuilder()
    .setName("status")
    .setDescription("Show the session, model, and connection status"),
].map((command) => command.toJSON());

const makeDiscordCommands = Effect.gen(function* () {
  const { discord } = yield* AppConfig;
  const { defaultCwd } = yield* HostEnvironment;
  const db = yield* GatewayDb;
  const pi = yield* PiDurableService;
  const backends = yield* BackendRouter;
  const sessions = yield* ChannelSessions;
  const router = yield* DiscordRouter;
  const transport = yield* DiscordTransport;
  const policy = {
    guildId: discord.guildId,
    allowedUserIds: new Set(discord.allowedUserIds),
  };

  const findForkSource = Effect.fnUntraced(function* (
    channel: DiscordChannel,
    messageId: string | null,
  ) {
    if (messageId === null) {
      const [latest] = yield* db.getRecentMessages(channel.id, 1);
      if (latest === undefined) {
        return yield* new RequestRejected({ message: "There is nothing to fork here yet." });
      }
      return latest;
    }

    const unknownMessage = new RequestRejected({
      message: "That message is not part of this channel's conversation.",
    });
    if (!isDiscordId(messageId)) {
      return yield* unknownMessage;
    }
    const record = yield* db.getMessageByDiscordId(messageId);
    if (Option.isSome(record)) {
      return record.value.discordChannelId === channel.id ? record.value : yield* unknownMessage;
    }
    const unfinished = yield* db.getUnfinishedTurn(messageId);
    if (Option.exists(unfinished, (turn) => turn.discordChannelId === channel.id)) {
      return yield* new RequestRejected({ message: STILL_WORKING });
    }
    return yield* unknownMessage;
  });

  const openForkThread = Effect.fnUntraced(function* (
    channel: DiscordChannel,
    source: MessageRecord,
    name: string,
  ) {
    if (channel.type !== ChannelType.GuildText) {
      return yield* transport.createThread(channel.parent?.id ?? channel.id, { name });
    }
    return yield* transport
      .createThread(channel.id, { name, messageId: source.discordMessageId })
      .pipe(
        Effect.catchIf(
          ({ reason }) => reason === "unavailable" || reason === "thread_exists",
          () => transport.createThread(channel.id, { name }),
        ),
      );
  });

  const createFork = Effect.fnUntraced(function* (
    channel: DiscordChannel,
    fork: PreparedFork,
    name: string,
  ) {
    const thread = yield* openForkThread(channel, fork.source, name);
    yield* sessions.bindFork(thread, fork);
    return thread;
  });

  const forkChannel = Effect.fnUntraced(function* (
    request: CommandRequest,
    channel: DiscordChannel,
  ) {
    if (channel.type === ChannelType.PrivateThread) {
      return yield* new RequestRejected({
        message: "Private threads cannot be forked: the new thread would expose their history.",
      });
    }

    const source = yield* findForkSource(channel, request.getOption("message_id"));
    const fork = yield* sessions.prepareFork(source);
    const name =
      formatThreadName(request.getOption("name") ?? "") ||
      formatThreadName(`Fork: ${source.contentText}`);
    const thread = yield* sessions.withLock(
      source.discordMessageId,
      createFork(channel, fork, name),
    );

    const link = messageLink(
      source.discordChannelId,
      source.discordMessageId,
      policy.guildId ?? "",
    );
    yield* transport.sendMessage(thread.id, { content: `🌿 Forked from ${link}` });
    yield* request.editReply(`🌿 ${channelMention(thread.id)}`);

    const prompt = request.getOption("prompt")?.trim() ?? "";
    if (prompt === "") {
      return;
    }
    const sent = yield* transport.sendMessage(thread.id, { content: prompt });
    yield* router.runTurn({ ...sent, channel: thread, content: prompt, attachments: [] });
  });

  const startFresh = Effect.fnUntraced(function* (
    request: CommandRequest,
    channel: DiscordChannel,
  ) {
    const name = formatThreadName(request.getOption("name") ?? "");
    const modelOverride = request.getOption("model");
    if (modelOverride !== null) {
      yield* backends.resolveModel({ sessionModelOverride: modelOverride });
    }

    if (name !== "" && channel.type === ChannelType.GuildText) {
      const prepared = yield* sessions.prepareFresh({ name, parent: channel }, modelOverride);
      const thread = yield* transport.createThread(channel.id, { name });
      yield* sessions.bindFresh(thread, prepared);
      yield* request.editReply(`Started a fresh conversation in ${channelMention(thread.id)}.`);
      return;
    }

    yield* sessions.withLock(
      channel.id,
      sessions
        .prepareFresh(channel, modelOverride)
        .pipe(Effect.flatMap((prepared) => sessions.bindFresh(channel, prepared))),
    );
    yield* request.editReply("Started a fresh conversation here.");
  });

  const currentModel = Effect.fnUntraced(function* (channel: DiscordChannel) {
    const binding = yield* db.getChannelSession(channel.id);
    const modelOverride = Option.isSome(binding) ? binding.value.modelOverride : null;
    return yield* sessions.effectiveModel(channel, modelOverride);
  });

  const changeModel = Effect.fnUntraced(function* (
    request: CommandRequest,
    channel: DiscordChannel,
  ) {
    const requested = request.getOption("model");
    if (requested === null) {
      const { modelId, source } = yield* currentModel(channel);
      yield* request.editReply(`Model: \`${modelId}\` (${source})`);
      return;
    }

    const modelOverride = requested === DEFAULT_MODEL ? null : requested;
    const { modelId, source } = yield* sessions.withLock(
      channel.id,
      sessions.setModelOverride(channel, modelOverride),
    );
    yield* request.editReply(`Model set to \`${modelId}\` (${source})`);
  });

  const stopTurn = Effect.fnUntraced(function* (request: CommandRequest, channel: DiscordChannel) {
    const binding = yield* db.getChannelSession(channel.id);
    const unfinished = yield* db.listUnfinishedTurns();
    const sessionIds = new Set(
      unfinished
        .filter((turn) => turn.discordChannelId === channel.id)
        .map((turn) => turn.sessionId),
    );
    if (Option.isSome(binding)) {
      sessionIds.add(binding.value.sessionId);
    }
    if (sessionIds.size === 0) {
      return yield* new RequestRejected({ message: "There is no conversation here yet." });
    }

    const found = yield* Effect.forEach(sessionIds, pi.getSession);
    const busySessions = Array.getSomes(found).filter(({ busy }) => busy);
    if (busySessions.length === 0) {
      return yield* new RequestRejected({ message: "Nothing is running here." });
    }
    yield* Effect.forEach(busySessions, ({ sessionId }) => pi.abortTurn(sessionId), {
      concurrency: "unbounded",
    });
    yield* request.editReply("Stopped.");
  });

  const showStatus = Effect.fnUntraced(function* (
    request: CommandRequest,
    channel: DiscordChannel,
  ) {
    const { modelId, source } = yield* currentModel(channel);
    const binding = yield* db.getChannelSession(channel.id);
    const session = Option.isSome(binding)
      ? yield* pi.getSession(binding.value.sessionId)
      : Option.none();
    const pingMs = yield* transport.pingMs;
    const uptime = Duration.format(Duration.seconds(Math.floor(process.uptime())));

    const bindingLines = Option.match(binding, {
      onNone: () => ["**Session:** not started"],
      onSome: ({ kind, sessionId, parentSessionId, forkEntryId }) => {
        const line = `**Session:** \`${sessionId}\` (${kind})`;
        if (parentSessionId === null) {
          return [line];
        }
        return [
          line,
          `**Forked from:** session \`${parentSessionId}\` at entry \`${forkEntryId}\``,
        ];
      },
    });
    const { cwd, state } = Option.match(session, {
      onNone: () => ({ cwd: defaultCwd, state: "idle" }),
      onSome: (info) => ({ cwd: info.cwd, state: info.busy ? "busy" : "idle" }),
    });
    const lines = [
      ...bindingLines,
      `**Model:** \`${modelId}\` (${source})`,
      `**Directory:** \`${cwd}\``,
      `**State:** ${state}`,
      `**Uptime:** ${uptime}`,
      `**Gateway ping:** ${pingMs === undefined ? "unknown" : `${pingMs} ms`}`,
    ];
    yield* request.editReply(lines.join("\n"));
  });

  const handlers = new Map([
    ["fork", forkChannel],
    ["new", startFresh],
    ["model", changeModel],
    ["stop", stopTurn],
    ["status", showStatus],
  ]);

  const runCommand = Effect.fnUntraced(function* (request: CommandRequest) {
    const access = checkInteraction(policy, request);
    if (access === "ignored") {
      return;
    }
    const handler = handlers.get(request.name);
    if (access === "unauthorized" || handler === undefined) {
      yield* request.replyPrivately(access === "unauthorized" ? UNAUTHORIZED : "Unknown command.");
      return;
    }

    yield* request.deferReply({ ephemeral: !PUBLIC_COMMANDS.has(request.name) });
    yield* transport.fetchChannel(request.channelId).pipe(
      Effect.flatMap((channel) => handler(request, channel)),
      Effect.catchTag("RequestRejected", ({ message }) => request.editReply(message)),
      Effect.catch((error) =>
        Effect.logError("Discord command failed", errorForLog(error)).pipe(
          Effect.andThen(request.editReply(formatErrorNotice(error.message))),
        ),
      ),
    );
  });

  const handleCommand = (request: CommandRequest) =>
    runCommand(request).pipe(
      Effect.catch((error) =>
        Effect.logError("Could not answer a Discord command", errorForLog(error)),
      ),
      Effect.annotateLogs({ command: request.name, discordChannelId: request.channelId }),
    );

  const findModels = Effect.fnUntraced(function* ({ commandName, query }: AutocompleteRequest) {
    const models = yield* backends.listModels();
    const modelIds = models.map(({ provider, id }) => formatModelId({ provider, modelId: id }));
    const choices = commandName === "model" ? [DEFAULT_MODEL, ...modelIds] : modelIds;
    const needle = query.trim().toLowerCase();
    return choices
      .filter((id) => id.length <= MAX_CHOICE_LENGTH && id.toLowerCase().includes(needle))
      .slice(0, MAX_CHOICES);
  });

  const handleAutocomplete = Effect.fnUntraced(
    function* (request: AutocompleteRequest) {
      const access = checkInteraction(policy, request);
      if (access === "ignored") {
        return;
      }
      if (access === "unauthorized") {
        yield* request.respond([]);
        return;
      }
      const choices = yield* findModels(request).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not list models", errorForLog(error)).pipe(Effect.as([])),
        ),
      );
      yield* request.respond(choices);
    },
    Effect.catch((error) =>
      Effect.logWarning("Could not answer an autocomplete request", errorForLog(error)),
    ),
  );

  return { handleCommand, handleAutocomplete };
});

export class DiscordCommands extends Context.Service<
  DiscordCommands,
  {
    readonly handleCommand: (request: CommandRequest) => Effect.Effect<void>;
    readonly handleAutocomplete: (request: AutocompleteRequest) => Effect.Effect<void>;
  }
>()("@beansie/server/discord/DiscordCommands") {
  static readonly layer = Layer.effect(DiscordCommands, makeDiscordCommands);
}
