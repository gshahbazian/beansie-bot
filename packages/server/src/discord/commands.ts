import {
  ChannelType,
  channelMention,
  messageLink,
  SlashCommandBuilder,
  time,
  TimestampStyles,
} from "discord.js";
import {
  Array,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Result,
  Schema,
} from "effect";
import type { SlashCommandStringOption, SlashCommandSubcommandBuilder } from "discord.js";

import { AppConfig } from "../config.ts";
import { DiscordId } from "../discord-id.ts";
import { errorForLog } from "../logging.ts";
import { DreamService, formatDreamFailure, formatDreamReply } from "../memory/dream.ts";
import { getPrompt } from "../prompts.ts";
import { renderHistory } from "../runtime/cli-providers/shared.ts";
import { completeText } from "../runtime/complete-text.ts";
import { HostEnvironment } from "../runtime/host-env.ts";
import { BackendRouter, formatModelId } from "../runtime/models.ts";
import { PiDurableService } from "../runtime/pi-durable.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import { Transcripts } from "../storage/transcripts.ts";
import { launchConflict, T3_NOT_CONFIGURED, T3CodeService } from "../t3/client.ts";
import { owningChannelId, SchedulerService } from "../watchers/scheduler.ts";
import { checkInteraction } from "./access.ts";
import {
  formatErrorNotice,
  formatReply,
  formatThreadName,
  MAX_MESSAGE_LENGTH,
  MAX_THREAD_NAME_LENGTH,
  truncate,
} from "./format.ts";
import { DiscordRouter } from "./router.ts";
import { ChannelSessions, STILL_WORKING } from "./sessions.ts";
import { DiscordTransport, RequestRejected } from "./transport.ts";
import type { CommittedEntry } from "../runtime/pi-durable.ts";
import type { ChannelSession, ScheduledJob } from "../storage/gateway-db.ts";
import type { MessageRecord } from "../storage/message-record.ts";
import type { TranscriptError } from "../storage/transcripts.ts";
import type { T3CodeError, T3LaunchResult, T3Project, T3ProjectPage } from "../t3/client.ts";
import type { PreparedFork, SessionError } from "./sessions.ts";
import type { DiscordChannel, DiscordError } from "./transport.ts";

const DEFAULT_MODEL = "default";
const MAX_CHOICES = 25;
const MAX_CHOICE_LENGTH = 100;
const MAX_DISCORD_ID_LENGTH = 19;
const UNAUTHORIZED = "Not authorized.";
const MAX_TOOL_RESULT_CHARS = 2000;
const NOT_A_FORK = "/summarize only runs inside forked threads.";

const SUMMARIZE_SYSTEM_PROMPT = getPrompt("summarize/system");
const SUMMARIZE_INSTRUCTIONS = getPrompt("summarize/instructions");

const MAX_SUMMARIZE_CHARS = 80_000;
const PUBLIC_REPLIES = new Set(["new", "model", "t3 start"]);
const MAX_T3_TITLE_LENGTH = 100;
const DEFAULT_T3_TITLE_LENGTH = 60;
const T3_PROJECT_PAGE_SIZE = 100;
const MAX_T3_PROJECT_PAGES = 100;

const isDiscordId = Schema.is(DiscordId);

const extractCommittedSummary = (entryText: string, prefix: string) =>
  entryText.startsWith(prefix) ? entryText.slice(prefix.length) : entryText;

export interface CommandRequest {
  readonly name: string;
  readonly subcommand: string | null;
  readonly guildId: string | null;
  readonly userId: string;
  readonly channelId: string;
  readonly getOption: (name: string) => string | null;
  readonly getIntegerOption: (name: string) => number | null;
  readonly getBooleanOption: (name: string) => boolean | null;
  readonly replyPrivately: (content: string) => Effect.Effect<void, DiscordError>;
  readonly deferReply: (options: {
    readonly ephemeral: boolean;
  }) => Effect.Effect<void, DiscordError>;
  readonly editReply: (content: string) => Effect.Effect<void, DiscordError>;
}

type CommandHandler = (
  request: CommandRequest,
  channel: DiscordChannel,
) => Effect.Effect<
  void,
  SessionError | DiscordError | RequestRejected | TranscriptError | T3CodeError
>;

export interface AutocompleteChoice {
  readonly name: string;
  readonly value: string;
}

export interface AutocompleteRequest {
  readonly commandName: string;
  readonly focusedOption: string;
  readonly guildId: string | null;
  readonly userId: string;
  readonly query: string;
  readonly respond: (
    choices: ReadonlyArray<AutocompleteChoice>,
  ) => Effect.Effect<void, DiscordError>;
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

const scheduleIdSubcommand =
  (name: string, description: string) => (subcommand: SlashCommandSubcommandBuilder) =>
    subcommand
      .setName(name)
      .setDescription(description)
      .addIntegerOption((option) =>
        option.setName("id").setDescription("Schedule ID").setMinValue(1).setRequired(true),
      );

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
    .setName("summarize")
    .setDescription("Post a summary of this fork back to the conversation it came from"),
  new SlashCommandBuilder()
    .setName("dream")
    .setDescription("Consolidate recent conversations into memory now"),
  new SlashCommandBuilder()
    .setName("status")
    .setDescription("Show the session, model, and connection status"),
  new SlashCommandBuilder()
    .setName("t3")
    .setDescription("Hand work off to T3 Code")
    .addSubcommand((subcommand) =>
      subcommand
        .setName("start")
        .setDescription("Start a T3 Code thread and link to it")
        .addStringOption((option) =>
          option.setName("message").setDescription("Task for the T3 Code agent").setRequired(true),
        )
        .addStringOption((option) =>
          option
            .setName("project")
            .setDescription("Project ID, name, or path (defaults to this channel's project)")
            .setAutocomplete(true),
        )
        .addStringOption((option) =>
          option
            .setName("title")
            .setDescription("Thread title (defaults to the start of the message)")
            .setMaxLength(MAX_T3_TITLE_LENGTH),
        )
        .addBooleanOption((option) =>
          option.setName("scratch").setDescription("Start in a new scratch folder with no project"),
        )
        .addStringOption((option) =>
          option
            .setName("worktree")
            .setDescription(
              "Branch, tag, or commit to base a new worktree on, such as origin/main",
            ),
        )
        .addStringOption((option) =>
          option.setName("branch").setDescription("Branch name for the new worktree"),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand.setName("projects").setDescription("List the projects registered in T3 Code"),
    ),
  new SlashCommandBuilder()
    .setName("schedule")
    .setDescription("Manage this channel's scheduled prompts")
    .addSubcommand((subcommand) =>
      subcommand.setName("list").setDescription("List this channel's schedules"),
    )
    .addSubcommand(scheduleIdSubcommand("pause", "Pause a schedule"))
    .addSubcommand(scheduleIdSubcommand("resume", "Resume a paused schedule"))
    .addSubcommand(scheduleIdSubcommand("delete", "Delete a schedule"))
    .addSubcommand(scheduleIdSubcommand("run", "Run a schedule right now")),
].map((command) => command.toJSON());

const findFork = (binding: Option.Option<ChannelSession>) => {
  if (Option.isNone(binding)) {
    return Option.none();
  }
  const { kind, sessionId, parentSessionId, forkEntryId } = binding.value;
  const destChannelId = binding.value.sourceChannelId ?? binding.value.parentChannelId;
  if (kind !== "fork" || parentSessionId === null || forkEntryId === null) {
    return Option.none();
  }
  if (destChannelId === null) {
    return Option.none();
  }
  return Option.some({ sessionId, parentSessionId, forkEntryId, destChannelId });
};

const t3LinkText = (title: string) =>
  truncate(
    title
      .replaceAll(/[[\]`]/gu, "")
      .replaceAll(/\s+/gu, " ")
      .trim(),
    MAX_T3_TITLE_LENGTH,
  ) || "Untitled thread";

const inlineCode = (value: string, maxLength: number) =>
  truncate(value.replaceAll("`", "'").replaceAll(/\s+/gu, " ").trim(), maxLength);

const t3Link = (title: string, link: string) => {
  if (/^https?:\/\//iu.test(link)) {
    return `[${t3LinkText(title)}](<${link}>)`;
  }
  return `**${t3LinkText(title)}**\n\`${inlineCode(link, 500)}\``;
};

const moreTail = (remaining: number, hasMore: boolean) => {
  if (remaining > 0) {
    return hasMore ? `\n…and ${remaining}+ more` : `\n…and ${remaining} more`;
  }
  return hasMore ? "\n…and more" : "";
};

const boundedList = (header: string, lines: ReadonlyArray<string>, hasMore = false) => {
  let reply = header;
  for (const [index, line] of lines.entries()) {
    const remaining = lines.length - index;
    const next = `${reply}\n${line}`;
    const withMore = `${next}${moreTail(remaining - 1, hasMore)}`;
    if (withMore.length > MAX_MESSAGE_LENGTH) {
      return `${reply}${moreTail(remaining, hasMore)}`;
    }
    reply = next;
  }
  return `${reply}${moreTail(0, hasMore)}`;
};

const formatT3Started = ({ threadId, title, link }: T3LaunchResult, branch: string | undefined) =>
  truncate(
    [
      `🚀 Started T3 thread ${t3Link(title, link)}`,
      ...(branch === undefined ? [] : [`**Branch:** \`${inlineCode(branch, 200)}\``]),
      `**Thread:** \`${inlineCode(threadId, 200)}\``,
    ].join("\n"),
    MAX_MESSAGE_LENGTH,
  );

const formatT3Project = ({ projectId, name, path }: T3Project) =>
  `• **${t3LinkText(name)}** · \`${inlineCode(path, 300)}\` · \`${inlineCode(projectId, 100)}\``;

const formatT3Projects = ({
  projects,
  hasMore,
}: {
  readonly projects: ReadonlyArray<T3Project>;
  readonly hasMore: boolean;
}) => {
  const header = "**T3 Code projects**";
  if (projects.length === 0) {
    return `${header}\nNo projects are registered in T3 Code yet.`;
  }
  return boundedList(header, projects.map(formatT3Project), hasMore);
};

const defaultT3Title = (message: string) => {
  const firstLine = message
    .split("\n")
    .map((line) => line.replaceAll(/\s+/gu, " ").trim())
    .find((line) => line.length > 0);
  return truncate(firstLine ?? "T3 task", DEFAULT_T3_TITLE_LENGTH);
};

const projectChoice = ({ projectId, name, path }: T3Project): AutocompleteChoice => ({
  name: truncate(`${name} · ${path}`, MAX_CHOICE_LENGTH),
  value: projectId,
});

const projectMatchesQuery = (query: string) => {
  const needle = query.trim().toLowerCase();
  return ({ projectId, name, path }: T3Project) =>
    [projectId, name, path].some((field) => field.toLowerCase().includes(needle));
};

const normalizePath = (path: string) => (path.length > 1 ? path.replace(/\/+$/u, "") : path);

const matchesProject = (query: string) => {
  const name = query.toLowerCase();
  const path = normalizePath(query);
  return (project: T3Project) =>
    project.projectId === query ||
    project.name.toLowerCase() === name ||
    normalizePath(project.path) === path;
};

const discordTime = (
  at: DateTime.Utc,
  style: typeof TimestampStyles.RelativeTime | typeof TimestampStyles.ShortDateTime,
) => time(Math.floor(DateTime.toEpochMillis(at) / 1000), style);

const scheduleTiming = (job: ScheduledJob) => {
  if (job.scheduleKind === "cron") {
    return `cron \`${inlineCode(job.cronExpr ?? "", 100)}\``;
  }
  return job.runAt === null
    ? "once"
    : `once ${discordTime(job.runAt, TimestampStyles.ShortDateTime)}`;
};

const scheduleNextRun = (job: ScheduledJob) => {
  if (job.nextRunAt !== null) {
    return `next ${discordTime(job.nextRunAt, TimestampStyles.RelativeTime)}`;
  }
  return job.enabled ? "no upcoming run" : "paused";
};

const formatSchedule = (job: ScheduledJob) =>
  [
    `• **#${job.id}** ${inlineCode(job.name, 100)}`,
    scheduleTiming(job),
    scheduleNextRun(job),
    job.lastStatus ?? "never run",
    `\`${inlineCode(job.prompt, 80)}\``,
  ].join(" · ");

const formatSchedules = (jobs: ReadonlyArray<ScheduledJob>) => {
  const header = "**Schedules**";
  if (jobs.length === 0) {
    return `${header}\nNo schedules in this channel yet. Ask me to add one.`;
  }
  return boundedList(header, jobs.map(formatSchedule));
};

const isPublicReply = ({ name, subcommand }: CommandRequest) =>
  PUBLIC_REPLIES.has(subcommand === null ? name : `${name} ${subcommand}`);

const requireOption = (request: CommandRequest, name: string) => {
  const value = request.getOption(name)?.trim() ?? "";
  if (value === "") {
    return Effect.fail(new RequestRejected({ message: `The ${name} option is required.` }));
  }
  return Effect.succeed(value);
};

const optionalOption = (request: CommandRequest, name: string) => {
  const value = request.getOption(name)?.trim() ?? "";
  return value === "" ? undefined : value;
};

const makeDiscordCommands = Effect.gen(function* () {
  const { discord } = yield* AppConfig;
  const { defaultCwd } = yield* HostEnvironment;
  const db = yield* GatewayDb;
  const pi = yield* PiDurableService;
  const backends = yield* BackendRouter;
  const sessions = yield* ChannelSessions;
  const router = yield* DiscordRouter;
  const transport = yield* DiscordTransport;
  const transcripts = yield* Transcripts;
  const dreams = yield* DreamService;
  const t3 = yield* T3CodeService;
  const scheduler = yield* SchedulerService;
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

  const stopChannelTurns = Effect.fnUntraced(function* (channelId: string) {
    const binding = yield* db.getChannelSession(channelId);
    const unfinished = (yield* db.listUnfinishedTurns()).filter(
      (turn) => turn.discordChannelId === channelId,
    );
    const sessionIds = new Set(unfinished.map((turn) => turn.sessionId));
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
    const stoppedSessions = new Set(busySessions.map(({ sessionId }) => sessionId));
    yield* Effect.forEach(
      unfinished.filter(({ sessionId }) => stoppedSessions.has(sessionId)),
      ({ sessionId, discordMessageId }) =>
        sessions.reconcileClaim(channelId, sessionId, discordMessageId, "keep"),
      { discard: true },
    );
  });

  const stopTurn = (request: CommandRequest, channel: DiscordChannel) =>
    stopChannelTurns(channel.id).pipe(Effect.andThen(request.editReply("Stopped.")));

  const summarizeBranch = Effect.fnUntraced(function* (entries: ReadonlyArray<CommittedEntry>) {
    const messages = entries.flatMap((entry) => entry.messages);
    let start = 0;
    let history = renderHistory(messages, MAX_TOOL_RESULT_CHARS);
    while (history.length > MAX_SUMMARIZE_CHARS && start < messages.length - 1) {
      start += 1;
      history = `[earlier messages truncated]\n\n${renderHistory(messages.slice(start), MAX_TOOL_RESULT_CHARS)}`;
    }
    const prompt = `${history}\n\n${SUMMARIZE_INSTRUCTIONS}`;
    const request = { systemPrompt: SUMMARIZE_SYSTEM_PROMPT, prompt };
    const models = backends.getModels();
    for (const model of yield* backends.nativeModels()) {
      const summary = yield* Effect.tryPromise((signal) =>
        completeText(models, model, request, signal),
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not summarize a fork", errorForLog(error)).pipe(Effect.as("")),
        ),
      );
      if (summary !== "") {
        return summary;
      }
    }
    return yield* new RequestRejected({
      message: "Could not summarize this fork: no model produced a summary.",
    });
  });

  const ensureDestinationMatches = Effect.fnUntraced(function* (
    destChannelId: string,
    parentSessionId: string,
  ) {
    const dest = yield* db.getChannelSession(destChannelId);
    if (Option.isNone(dest) || dest.value.sessionId !== parentSessionId) {
      return yield* new RequestRejected({
        message: `${channelMention(destChannelId)} has started a new conversation since this fork, so the summary was not delivered.`,
      });
    }
  });

  const deliverSummary = Effect.fnUntraced(function* (
    destChannelId: string,
    parentSessionId: string,
    threadMention: string,
    requestId: string,
    generatedSummary: string | null,
  ) {
    yield* ensureDestinationMatches(destChannelId, parentSessionId);
    const prefix = `[Summary from forked thread ${threadMention}]: `;
    const existingEntryId = yield* pi.findPassiveSubmission(parentSessionId, requestId);

    let entryId: string;
    let summary: string;
    if (Option.isSome(existingEntryId)) {
      entryId = existingEntryId.value;
      const storedText = yield* pi.getEntryText(parentSessionId, entryId);
      if (Option.isNone(storedText)) {
        return yield* new RequestRejected({
          message: "Could not load the previously saved summary for this fork.",
        });
      }
      summary = extractCommittedSummary(storedText.value, prefix);
    } else {
      if (generatedSummary === null) {
        return yield* new RequestRejected({
          message: "Could not summarize this fork: no model produced a summary.",
        });
      }
      summary = generatedSummary;
      entryId = yield* pi
        .appendPassiveUserMessage(parentSessionId, `${prefix}${summary}`, { requestId })
        .pipe(
          Effect.catchIf(
            ({ reason }) => reason === "session_busy",
            () =>
              new RequestRejected({
                message: `${channelMention(destChannelId)} is busy right now. Try /summarize again once it finishes.`,
              }),
          ),
        );
    }

    const parts = formatReply(`🌿 **Summary from ${threadMention}**\n\n${summary}`);
    const alreadySent = yield* db.countMessagesForEntry(parentSessionId, entryId);
    if (alreadySent >= parts.length) {
      return "already_posted" as const;
    }

    for (const part of parts.slice(alreadySent)) {
      const sent = yield* transport.sendMessage(destChannelId, {
        content: part.content,
        files: part.files,
      });
      const record = {
        discordMessageId: sent.id,
        discordChannelId: destChannelId,
        sessionId: parentSessionId,
        entryId,
        role: "user",
        contentText: part.recordedText,
        createdAt: DateTime.makeUnsafe(sent.createdTimestamp),
      } satisfies MessageRecord;
      yield* transcripts.append(record);
      yield* db.recordMessage(record);
    }
    return "posted" as const;
  });

  const summarizeFork = Effect.fnUntraced(function* (
    request: CommandRequest,
    channel: DiscordChannel,
  ) {
    const fork = findFork(yield* db.getChannelSession(channel.id));
    if (Option.isNone(fork)) {
      return yield* new RequestRejected({ message: NOT_A_FORK });
    }
    const { sessionId, parentSessionId, forkEntryId, destChannelId } = fork.value;
    const branch = yield* pi.getBranchEntries(sessionId, forkEntryId);
    const lastEntry = branch.at(-1);
    if (lastEntry === undefined) {
      return yield* new RequestRejected({
        message: "Nothing has happened in this fork since it branched off.",
      });
    }

    yield* ensureDestinationMatches(destChannelId, parentSessionId);
    const requestId = `summarize:${sessionId}:${lastEntry.entryId}`;
    const existing = yield* pi.findPassiveSubmission(parentSessionId, requestId);
    if (Option.isNone(existing) && (yield* pi.isSessionBusy(parentSessionId))) {
      return yield* new RequestRejected({
        message: `${channelMention(destChannelId)} is busy right now. Try /summarize again once it finishes.`,
      });
    }

    const generatedSummary = Option.isSome(existing) ? null : yield* summarizeBranch(branch);
    const thread = channelMention(channel.id);
    const outcome = yield* sessions.withLock(
      destChannelId,
      deliverSummary(destChannelId, parentSessionId, thread, requestId, generatedSummary),
    );
    yield* request.editReply(
      outcome === "already_posted"
        ? `This fork has already been summarized to ${channelMention(destChannelId)}.`
        : `Summary posted to ${channelMention(destChannelId)}.`,
    );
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

  const runDream = Effect.fnUntraced(function* (request: CommandRequest) {
    const result = yield* dreams.runNow().pipe(
      Effect.mapError(
        (error) =>
          new RequestRejected({
            message: Match.valueTags(error, {
              DreamAlreadyRunningError: ({ message }) => message,
              DreamError: formatDreamFailure,
            }),
          }),
      ),
    );
    yield* request.editReply(formatDreamReply(result));
  });

  const channelProjectPath = Effect.fnUntraced(function* (channel: DiscordChannel) {
    for (const channelId of [channel.id, channel.parent?.id]) {
      if (channelId === undefined) {
        continue;
      }
      const binding = yield* db.getChannelSession(channelId);
      if (Option.isSome(binding) && binding.value.defaultProjectPath !== null) {
        return binding.value.defaultProjectPath;
      }
    }
    return null;
  });

  const listAllProjects = Effect.fnUntraced(function* () {
    const projects: Array<T3Project> = [];
    const seen = new Set<number>();
    let cursor: number | null = 0;
    for (
      let page = 0;
      cursor !== null && !seen.has(cursor) && page < MAX_T3_PROJECT_PAGES;
      page += 1
    ) {
      seen.add(cursor);
      const result: T3ProjectPage = yield* t3.listProjects({ limit: T3_PROJECT_PAGE_SIZE, cursor });
      projects.push(...result.projects);
      cursor = result.nextCursor;
    }
    return { projects, hasMore: cursor !== null && !seen.has(cursor) };
  });

  const findProject = Effect.fnUntraced(function* (query: string) {
    const { projects, hasMore } = yield* listAllProjects();
    const exact = projects.find(({ projectId }) => projectId === query);
    if (exact !== undefined) {
      return exact.projectId;
    }
    if (hasMore) {
      return yield* new RequestRejected({
        message: `Too many T3 Code projects to resolve \`${inlineCode(query, 200)}\` reliably. Pass an exact project ID from T3 Code.`,
      });
    }
    const matches = projects.filter(matchesProject(query));
    const [match] = matches;
    if (match === undefined) {
      return yield* new RequestRejected({
        message: `No T3 Code project matches \`${inlineCode(query, 200)}\`. See /t3 projects.`,
      });
    }
    if (matches.length > 1) {
      return yield* new RequestRejected({
        message: boundedList(
          `\`${inlineCode(query, 200)}\` matches more than one T3 Code project. Pass a project ID:`,
          matches.map(formatT3Project),
        ),
      });
    }
    return match.projectId;
  });

  const resolveProjectId = Effect.fnUntraced(function* (
    request: CommandRequest,
    channel: DiscordChannel,
  ) {
    const project = optionalOption(request, "project");
    if (project !== undefined) {
      return yield* findProject(project);
    }
    if (request.getBooleanOption("scratch") === true) {
      return undefined;
    }
    const defaultPath = yield* channelProjectPath(channel);
    if (defaultPath === null) {
      return yield* new RequestRejected({
        message: "Pass a project (see /t3 projects), or scratch:True for a project-free thread.",
      });
    }
    return yield* findProject(defaultPath);
  });

  const noteT3Launch = (
    discordChannelId: string,
    { threadId, title, link }: T3LaunchResult,
    message: string,
  ) =>
    db.enqueuePassiveNote({
      discordChannelId,
      requestId: `t3-start:${threadId}`,
      content: [
        `[/t3 start]: I started the T3 Code thread "${title}" (threadId: ${threadId}, link: ${link}) with this task:`,
        message,
      ].join("\n"),
    });

  const startT3Thread = Effect.fnUntraced(function* (
    request: CommandRequest,
    channel: DiscordChannel,
  ) {
    const message = yield* requireOption(request, "message");
    const title = optionalOption(request, "title") ?? defaultT3Title(message);
    const scratch = request.getBooleanOption("scratch") === true ? true : undefined;
    const worktree = optionalOption(request, "worktree");
    const branch = optionalOption(request, "branch");
    const conflict = launchConflict({
      projectId: optionalOption(request, "project"),
      scratch,
      worktree,
      branch,
    });
    if (conflict !== undefined) {
      return yield* new RequestRejected({ message: conflict });
    }
    const launched = yield* t3.launchThread({
      projectId: yield* resolveProjectId(request, channel),
      scratch,
      title,
      message,
      worktree,
      branch,
    });
    yield* noteT3Launch(channel.id, launched, message).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not save the T3 launch note", errorForLog(error)),
      ),
    );
    yield* request
      .editReply(formatT3Started(launched, branch))
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not send the T3 launch confirmation", errorForLog(error)),
        ),
      );
    yield* sessions
      .withLock(channel.id, sessions.flushPassiveNotes(channel.id))
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not flush pending conversation notes", errorForLog(error)),
        ),
      );
  });

  const listT3Projects = Effect.fnUntraced(function* (request: CommandRequest) {
    yield* request.editReply(formatT3Projects(yield* listAllProjects()));
  });

  const runT3 = (request: CommandRequest, channel: DiscordChannel) =>
    Match.value(t3.enabled ? request.subcommand : "disabled").pipe(
      Match.when("disabled", () =>
        Effect.fail(new RequestRejected({ message: T3_NOT_CONFIGURED })),
      ),
      Match.when("start", () => startT3Thread(request, channel)),
      Match.when("projects", () => listT3Projects(request)),
      Match.orElse(() => Effect.fail(new RequestRejected({ message: "Unknown /t3 subcommand." }))),
    );

  const manageSchedule = Effect.fnUntraced(function* (
    request: CommandRequest,
    channelId: string,
    id: number,
  ) {
    switch (request.subcommand) {
      case "pause": {
        const job = yield* scheduler.setEnabled(id, false, channelId);
        return `⏸️ Paused schedule #${job.id}.`;
      }
      case "resume": {
        const job = yield* scheduler.setEnabled(id, true, channelId);
        return `▶️ Resumed schedule #${job.id}: ${scheduleNextRun(job)}.`;
      }
      case "delete": {
        yield* scheduler.deleteJob(id, channelId);
        return `🗑️ Deleted schedule #${id}.`;
      }
      case "run": {
        const job = yield* scheduler.runNowForChannel(channelId, id);
        return `⏰ Started schedule #${job.id}.`;
      }
      default:
        return yield* new RequestRejected({ message: "Unknown /schedule subcommand." });
    }
  });

  const runSchedule = Effect.fnUntraced(
    function* (request: CommandRequest, channel: DiscordChannel) {
      const owner = owningChannelId(channel);
      if (Result.isFailure(owner)) {
        return yield* new RequestRejected({ message: owner.failure });
      }
      if (request.subcommand === "list") {
        yield* request.editReply(formatSchedules(yield* scheduler.listJobs(owner.success)));
        return;
      }
      const id = request.getIntegerOption("id");
      if (id === null) {
        return yield* new RequestRejected({ message: "The id option is required." });
      }
      yield* request.editReply(yield* manageSchedule(request, owner.success, id));
    },
    Effect.catchTag("ScheduleError", ({ message }) =>
      Effect.fail(new RequestRejected({ message })),
    ),
  );

  const handlers = new Map<string, CommandHandler>([
    ["fork", forkChannel],
    ["new", startFresh],
    ["model", changeModel],
    ["stop", stopTurn],
    ["summarize", summarizeFork],
    ["dream", runDream],
    ["status", showStatus],
    ["t3", runT3],
    ["schedule", runSchedule],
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

    yield* request.deferReply({ ephemeral: !isPublicReply(request) });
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
      .slice(0, MAX_CHOICES)
      .map((id): AutocompleteChoice => ({ name: id, value: id }));
  });

  const findProjects = Effect.fnUntraced(function* ({ query }: AutocompleteRequest) {
    if (!t3.enabled) {
      return [];
    }
    const { projects } = yield* listAllProjects();
    return projects.filter(projectMatchesQuery(query)).slice(0, MAX_CHOICES).map(projectChoice);
  });

  const findChoices = (request: AutocompleteRequest) => {
    if (request.commandName === "t3" && request.focusedOption === "project") {
      return findProjects(request).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not list T3 Code projects", errorForLog(error)).pipe(
            Effect.as([]),
          ),
        ),
      );
    }
    return findModels(request).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not list models", errorForLog(error)).pipe(Effect.as([])),
      ),
    );
  };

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
      yield* request.respond(yield* findChoices(request));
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
