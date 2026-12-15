import {
  Array as Arr,
  Context,
  Data,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Latch,
  Layer,
  Option,
  Order,
  Schedule,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import type { FileSystem, Path } from "effect";

import { AppConfig } from "../config.ts";
import { errorForLog } from "../logging.ts";
import { PiDurableError, PiDurableService } from "../runtime/pi-durable.ts";
import { DbError, GatewayDb } from "../storage/gateway-db.ts";
import { Transcripts } from "../storage/transcripts.ts";
import { isAllowedMessage, isAllowedReaction } from "./access.ts";
import {
  buildPassiveInput,
  buildUserInput,
  checkAttachmentLimits,
  describeMessage,
} from "./attachments.ts";
import { formatErrorNotice, formatReactionPrompt } from "./format.ts";
import { ChannelSessions } from "./sessions.ts";
import { react, retryDelivery, streamTurn, withReplyTo } from "./streamer.ts";
import { DiscordError, DiscordTransport, isUnavailable, RequestRejected } from "./transport.ts";
import type { TurnEvent } from "../runtime/pi-durable.ts";
import type { ChannelSession, DiscordTurn } from "../storage/gateway-db.ts";
import type { MessageRecord } from "../storage/message-record.ts";
import type { DeliveredReply, MessageTarget, ReplyTurn, TurnRecorder } from "./streamer.ts";
import type {
  DiscordChannel,
  FetchedMessage,
  InboundMessage,
  InboundReaction,
  TurnMessage,
} from "./transport.ts";

export type ConnectionState = "connected" | "reconnecting";

export interface TurnDelivery {
  readonly replyTo: string | null;
  readonly statusTarget: MessageTarget | null;
  readonly catchUp: boolean;
}

const defaultDelivery = (message: TurnMessage): TurnDelivery => ({
  replyTo: message.id,
  statusTarget: { channelId: message.channel.id, messageId: message.id },
  catchUp: true,
});

export type RunOutcome =
  | "completed"
  | "failed"
  | "stopped"
  | "interrupted"
  | "rejected"
  | "skipped"
  | "undeliverable"
  | "undelivered";

interface TurnTarget {
  readonly message: TurnMessage;
  readonly sessionId: string;
  readonly modelId: string | null;
  readonly replyMessageId: string | null;
  readonly generation: number | null;
  readonly delivery: TurnDelivery;
}

interface StartedTurn extends TurnTarget {
  readonly events: Stream.Stream<TurnEvent, PiDurableError>;
}

interface StartedReaction {
  readonly sessionId: string;
  readonly modelId: string | null;
  readonly events: Stream.Stream<TurnEvent, PiDurableError>;
}

interface RecoveredTurn {
  readonly message: TurnMessage;
  readonly fetched: FetchedMessage | null;
  readonly delivery: TurnDelivery;
}

type Admission = Data.TaggedEnum<{
  readonly Skipped: Record<never, never>;
  readonly Interrupted: Record<never, never>;
  readonly Started: { readonly turn: StartedTurn };
  readonly Failed: { readonly sessionId: string; readonly error: Error };
}>;

const Admission = Data.taggedEnum<Admission>();

const CATCHUP_LIMIT = 50;
const RECOVERY_RETRIES = 3;

const isTransient = (error: unknown) => {
  if (error instanceof DiscordError) {
    return error.reason === "request_failed";
  }
  if (error instanceof PiDurableError) {
    return error.reason === "harness_failed";
  }
  return error instanceof DbError;
};

const retryRecovery = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.retry(effect, {
    while: isTransient,
    schedule: Schedule.exponential("500 millis"),
    times: RECOVERY_RETRIES,
  });

const catchupRequestId = (messageId: string) => `catchup:${messageId}`;

const offlineHeader = (createdTimestamp: number) => {
  const iso = DateTime.formatIso(DateTime.makeUnsafe(createdTimestamp));
  return `[Sent while beansie-bot was offline at ${iso.replace(/\.\d{3}Z$/u, "Z")}]`;
};

const bySnowflake = Order.mapInput(Order.BigInt, (message: FetchedMessage) => BigInt(message.id));

const isShutdown = (error: Error) =>
  error instanceof PiDurableError && error.reason === "harness_closed";

const logUnsentNotice = (error: Error) =>
  Effect.logError("Discord failure notice could not be sent", errorForLog(error));

const messageLogs = (discordMessageId: string, discordChannelId: string) =>
  Effect.annotateLogs({ discordMessageId, discordChannelId });

const turnSpan = (discordMessageId: string, discordChannelId: string, isRecovery: boolean) =>
  Effect.withSpan("DiscordRouter.handleTurn", {
    root: true,
    attributes: {
      "discord.message_id": discordMessageId,
      "discord.channel_id": discordChannelId,
      "beansie.recovered": isRecovery,
    },
  });

const reactionSpan = ({ messageId, channelId }: InboundReaction) =>
  Effect.withSpan("DiscordRouter.handleReaction", {
    root: true,
    attributes: { "discord.message_id": messageId, "discord.channel_id": channelId },
  });

const annotateOutcome = (outcome: string) => Effect.annotateCurrentSpan("beansie.outcome", outcome);

const settleAs = (outcome: RunOutcome) => annotateOutcome(outcome).pipe(Effect.as(outcome));

const streamReply = (reply: ReplyTurn, recorder: TurnRecorder) =>
  streamTurn(reply, recorder).pipe(
    Effect.catchIf(isUnavailable, (error) =>
      Effect.logWarning("Discord reply has nowhere to go", errorForLog(error)).pipe(
        Effect.as("undeliverable" as const),
      ),
    ),
    Effect.catch((error) =>
      Effect.logError("Discord reply could not be delivered", errorForLog(error)).pipe(
        Effect.as("undelivered" as const),
      ),
    ),
  );

const makeDiscordRouter = Effect.gen(function* () {
  const { discord } = yield* AppConfig;
  const db = yield* GatewayDb;
  const transcripts = yield* Transcripts;
  const pi = yield* PiDurableService;
  const sessions = yield* ChannelSessions;
  const transport = yield* DiscordTransport;
  const services = yield* Effect.context<
    AppConfig | DiscordTransport | FileSystem.FileSystem | Path.Path
  >();
  const scope = yield* Effect.scope;
  const hasRecovered = yield* Latch.make();
  const connectionLock = yield* Semaphore.make(1);
  const caughtUpChannels = new Set<string>();
  let isReconnecting = false;
  let generation = 0;
  const policy = {
    guildId: discord.guildId,
    allowedUserIds: new Set(discord.allowedUserIds),
  };

  const recordMessage = Effect.fnUntraced(function* (record: MessageRecord) {
    const existing = yield* db.getMessageByDiscordId(record.discordMessageId);
    const isRecorded = Option.exists(
      existing,
      ({ entryId, contentText }) =>
        entryId === record.entryId &&
        (record.role === "user" || contentText === record.contentText),
    );
    if (isRecorded) {
      return;
    }
    yield* transcripts.append(record);
    yield* db.recordMessage(record);
  });

  const recordUserMessage = (message: TurnMessage, sessionId: string, entryId: string) =>
    recordMessage({
      discordChannelId: message.channel.id,
      sessionId,
      discordMessageId: message.id,
      entryId,
      role: "user",
      contentText: describeMessage(message),
      createdAt: DateTime.makeUnsafe(message.createdTimestamp),
    });

  const advanceCursor = (
    message: TurnMessage,
    turnGeneration: number | null,
    shouldCatchUp: boolean,
  ) => {
    const channelId = message.channel.id;
    if (turnGeneration === null || !shouldCatchUp) {
      return Effect.void;
    }
    const isCaughtUp = () => caughtUpChannels.has(channelId) && generation === turnGeneration;
    return connectionLock.withPermits(1)(
      db.advanceCatchupCursor(channelId, message.id, isCaughtUp).pipe(Effect.asVoid),
    );
  };

  const recordReply = (discordChannelId: string, sessionId: string) => (reply: DeliveredReply) =>
    recordMessage({
      discordChannelId,
      sessionId,
      discordMessageId: reply.messageId,
      entryId: reply.entryId,
      role: "assistant",
      contentText: reply.contentText,
      createdAt: DateTime.makeUnsafe(reply.createdTimestamp),
    });

  const recorderFor = ({
    message,
    sessionId,
    generation: turnGeneration,
    delivery,
  }: TurnTarget): TurnRecorder => {
    return {
      accepted: (entryId: string) =>
        db.settleClaimedPassiveNotes(message.channel.id, message.id).pipe(
          Effect.retry({ times: 1, schedule: Schedule.exponential("200 millis") }),
          Effect.catch((error) =>
            Effect.logWarning("Could not settle claimed conversation notes", errorForLog(error)),
          ),
          Effect.andThen(recordUserMessage(message, sessionId, entryId)),
          Effect.andThen(advanceCursor(message, turnGeneration, delivery.catchUp)),
        ),
      replyCreated: (replyMessageId: string) => db.setTurnReply(message.id, replyMessageId),
      replyDelivered: recordReply(message.channel.id, sessionId),
    };
  };

  const reactionRecorder = (channelId: string, sessionId: string): TurnRecorder => ({
    accepted: () => Effect.void,
    replyCreated: () => Effect.void,
    replyDelivered: recordReply(channelId, sessionId),
  });

  const replyFailure = Effect.fnUntraced(function* (
    message: TurnMessage,
    delivery: TurnDelivery,
    error: Error,
  ) {
    yield* Effect.logError("Discord turn could not start", errorForLog(error));
    const notice = withReplyTo({ content: formatErrorNotice(error.message) }, delivery.replyTo);
    yield* retryDelivery(transport.sendMessage(message.channel.id, notice));
    yield* react(delivery.statusTarget, "failed");
  });

  const resumeSubmittedTurn = Effect.fnUntraced(function* (target: TurnTarget) {
    const { message, sessionId } = target;
    const resumed = yield* pi.resumeTurn(sessionId, message.id);
    if (Option.isNone(resumed)) {
      return Option.none<StartedTurn>();
    }
    yield* sessions.reconcileClaim(message.channel.id, sessionId, message.id);
    return Option.some<StartedTurn>({ ...target, events: resumed.value.events });
  });

  const startTurn = Effect.fnUntraced(function* (target: TurnTarget) {
    const { message, sessionId } = target;
    const channelId = message.channel.id;
    const input = yield* buildUserInput(message);
    const pending = yield* db
      .claimPendingPassiveNotes(channelId, message.id)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not claim pending conversation notes", errorForLog(error)).pipe(
            Effect.as([]),
          ),
        ),
      );
    const notes = pending.map(({ content }) => ({ type: "text" as const, text: content }));
    const userInput =
      notes.length === 0
        ? input
        : [
            ...notes,
            ...(typeof input === "string" ? [{ type: "text" as const, text: input }] : input),
          ];
    return yield* pi.startTurn(sessionId, userInput, { requestId: message.id }).pipe(
      Effect.map((events) => ({ ...target, events }) satisfies StartedTurn),
      Effect.catch(
        Effect.fnUntraced(function* (error) {
          if (isShutdown(error)) {
            return yield* error;
          }
          const resumed = yield* retryRecovery(resumeSubmittedTurn(target)).pipe(
            Effect.tapError((failure) =>
              Effect.logWarning(
                "Could not verify the Discord turn submission",
                errorForLog(failure),
              ),
            ),
            Effect.mapError(() => error),
          );
          if (Option.isSome(resumed)) {
            return resumed.value;
          }
          yield* sessions.reconcileClaim(channelId, sessionId, message.id);
          return yield* error;
        }),
      ),
    );
  });

  const isIngested = Effect.fnUntraced(function* (message: TurnMessage) {
    if (Option.isSome(yield* db.getMessageByDiscordId(message.id))) {
      return true;
    }
    return yield* db.hasDiscordTurn(message.id);
  });

  const repairPassiveRecord = Effect.fnUntraced(function* (message: TurnMessage) {
    const binding = yield* db.getChannelSession(message.channel.id);
    if (Option.isNone(binding)) {
      return false;
    }
    const { sessionId } = binding.value;
    const entryId = yield* pi.findPassiveSubmission(sessionId, catchupRequestId(message.id));
    if (Option.isNone(entryId)) {
      return false;
    }
    yield* recordUserMessage(message, sessionId, entryId.value);
    return true;
  });

  const ingestMissed = Effect.fnUntraced(function* (sessionId: string, missed: FetchedMessage) {
    const input = yield* buildPassiveInput(missed, offlineHeader(missed.createdTimestamp));
    const entryId = yield* pi.appendPassiveUserMessage(sessionId, input, {
      requestId: catchupRequestId(missed.id),
    });
    yield* recordUserMessage(missed, sessionId, entryId);
    yield* react({ channelId: missed.channel.id, messageId: missed.id }, "caughtUp");
  });

  const catchUp = Effect.fnUntraced(
    function* (binding: ChannelSession, message: TurnMessage, turnGeneration: number) {
      const channelId = message.channel.id;
      const isCurrent = () => generation === turnGeneration;
      if (caughtUpChannels.has(channelId) && isCurrent()) {
        return;
      }

      const cursor = binding.catchupCursorMessageId;
      let latestId: string | undefined;
      if (cursor !== null) {
        if (yield* pi.isSessionBusy(binding.sessionId)) {
          return;
        }
        const fetched = yield* transport.fetchMessagesBefore(channelId, message.id, CATCHUP_LIMIT);
        const candidates = fetched.filter(
          (missed) => BigInt(missed.id) > BigInt(cursor) && isAllowedMessage(policy, missed),
        );
        const unseen = yield* Effect.filter(candidates, (missed) =>
          Effect.map(isIngested(missed), (isSeen) => !isSeen),
        );
        const missed = Arr.sort(unseen, bySnowflake);
        yield* Effect.forEach(missed, (entry) => ingestMissed(binding.sessionId, entry), {
          discard: true,
        });
        latestId = missed.at(-1)?.id;
        if (missed.length > 0) {
          yield* Effect.logInfo("Caught up on missed Discord messages", { count: missed.length });
        }
      }

      yield* connectionLock.withPermits(1)(
        Effect.gen(function* () {
          if (latestId !== undefined) {
            yield* db.advanceCatchupCursor(channelId, latestId, isCurrent);
          }
          if (isCurrent()) {
            caughtUpChannels.add(channelId);
          }
        }),
      );
    },
    (effect) =>
      Effect.catch(effect, (error) =>
        Effect.logWarning("Could not catch up on missed Discord messages", errorForLog(error)),
      ),
  );

  const admit = Effect.fnUntraced(function* (
    message: TurnMessage,
    turnGeneration: number,
    delivery: TurnDelivery,
  ) {
    if ((yield* isIngested(message)) || (yield* repairPassiveRecord(message))) {
      return Admission.Skipped();
    }
    yield* checkAttachmentLimits(message);
    const { binding, modelId, isNewFork } = yield* sessions.resolve(message.channel);
    const { sessionId } = binding;
    if (delivery.catchUp) {
      yield* catchUp(binding, message, turnGeneration);
    }
    const isNew = yield* db.admitTurn({
      discordMessageId: message.id,
      discordChannelId: message.channel.id,
      sessionId,
    });
    if (!isNew) {
      return Admission.Skipped();
    }

    if (isNewFork) {
      yield* react(delivery.statusTarget, "forked");
    }
    const target = {
      message,
      sessionId,
      modelId,
      replyMessageId: null,
      generation: turnGeneration,
      delivery,
    };
    return yield* startTurn(target).pipe(
      Effect.map((turn) => Admission.Started({ turn })),
      Effect.catch((error) =>
        Effect.succeed(
          isShutdown(error) ? Admission.Interrupted() : Admission.Failed({ sessionId, error }),
        ),
      ),
    );
  });

  const failTurn = (message: TurnMessage, delivery: TurnDelivery, error: Error) =>
    replyFailure(message, delivery, error).pipe(
      Effect.catchIf(isUnavailable, () => Effect.void),
      Effect.catch(logUnsentNotice),
      Effect.andThen(db.completeTurn(message.id, "failed")),
      Effect.catch((error_) =>
        Effect.logError("Could not settle a failed Discord turn", errorForLog(error_)),
      ),
    );

  const deliver = Effect.fnUntraced(
    function* (turn: StartedTurn) {
      const { message, modelId, delivery } = turn;
      yield* Effect.annotateCurrentSpan({
        "beansie.session_id": turn.sessionId,
        "beansie.model": modelId ?? "unknown",
      });
      yield* Effect.logInfo("Discord turn started", { model: modelId });
      const [duration, outcome] = yield* streamReply(
        {
          channelId: message.channel.id,
          replyTo: delivery.replyTo,
          statusTarget: delivery.statusTarget,
          replyMessageId: turn.replyMessageId,
          events: turn.events.pipe(
            Stream.tapError(() =>
              sessions.reconcileClaim(message.channel.id, turn.sessionId, message.id),
            ),
          ),
        },
        recorderFor(turn),
      ).pipe(
        Effect.tap((result) => {
          if (result === "interrupted") {
            return Effect.void;
          }
          return db.completeTurn(message.id, result).pipe(
            Effect.retry({ times: 3, schedule: Schedule.exponential("200 millis") }),
            Effect.catch((error) =>
              Effect.logError("Could not settle Discord turn", {
                outcome: result,
                error: errorForLog(error),
              }),
            ),
          );
        }),
        Effect.timed,
      );
      yield* annotateOutcome(outcome);
      yield* Effect.logInfo("Discord turn finished", {
        model: modelId,
        outcome,
        durationMs: Math.round(Duration.toMillis(duration)),
      });
      return outcome;
    },
    (effect, { sessionId }) => Effect.annotateLogs(effect, { sessionId }),
  );

  const runTurnWithGeneration = (
    message: TurnMessage,
    turnGeneration: number,
    delivery: TurnDelivery,
  ): Effect.Effect<RunOutcome> =>
    Effect.gen(function* () {
      yield* hasRecovered.await;
      const admission = yield* sessions.withLock(
        message.channel.id,
        admit(message, turnGeneration, delivery),
      );
      return yield* Admission.$match(admission, {
        Skipped: () => settleAs("skipped"),
        Interrupted: () => settleAs("interrupted"),
        Started: ({ turn }) => deliver(turn),
        Failed: ({ sessionId, error }) =>
          failTurn(message, delivery, error).pipe(
            Effect.andThen(settleAs("failed")),
            Effect.annotateLogs({ sessionId }),
          ),
      });
    }).pipe(
      Effect.scoped,
      Effect.catchTag("RequestRejected", (rejection) => {
        const notice = withReplyTo({ content: rejection.message }, delivery.replyTo);
        return transport
          .sendMessage(message.channel.id, notice)
          .pipe(Effect.catch(logUnsentNotice), Effect.andThen(settleAs("rejected")));
      }),
      Effect.catch((error) => {
        if (isShutdown(error)) {
          return settleAs("interrupted");
        }
        return replyFailure(message, delivery, error).pipe(
          Effect.catch(logUnsentNotice),
          Effect.andThen(settleAs("failed")),
        );
      }),
      messageLogs(message.id, message.channel.id),
      Effect.provide(services),
      turnSpan(message.id, message.channel.id, false),
    );

  const runTurnWithOutcome = (message: TurnMessage, delivery?: TurnDelivery) =>
    Effect.flatMap(connectionLock.withPermits(1)(Effect.sync(() => generation)), (turnGeneration) =>
      runTurnWithGeneration(message, turnGeneration, delivery ?? defaultDelivery(message)),
    );

  const runTurn = (message: TurnMessage) => Effect.asVoid(runTurnWithOutcome(message));

  const captureConnection = connectionLock.withPermits(1)(
    Effect.sync(() => (isReconnecting ? Option.none<number>() : Option.some(generation))),
  );

  const handleMessage = Effect.fnUntraced(function* (message: InboundMessage) {
    const { channel } = message;
    if (channel === null || !isAllowedMessage(policy, message)) {
      return;
    }
    const turnGeneration = yield* captureConnection;
    if (Option.isNone(turnGeneration)) {
      yield* Effect.logDebug("Ignoring a Discord message replayed while reconnecting");
      return;
    }
    const turnMessage = { ...message, channel };
    yield* Effect.asVoid(
      runTurnWithGeneration(turnMessage, turnGeneration.value, defaultDelivery(turnMessage)),
    );
  });

  const admitReaction = Effect.fnUntraced(function* (reaction: InboundReaction) {
    const binding = yield* db.getChannelSession(reaction.channelId);
    if (Option.isNone(binding)) {
      return Option.none<StartedReaction>();
    }
    const { sessionId } = binding.value;
    const reacted = Option.filter(
      yield* db.getMessageByDiscordId(reaction.messageId),
      (record) => record.role === "assistant" && record.sessionId === sessionId,
    );
    if (Option.isNone(reacted)) {
      return Option.none<StartedReaction>();
    }
    const channel = yield* transport.fetchChannel(reaction.channelId);
    const modelId = Option.getOrNull(yield* sessions.syncWorkspace(channel, sessionId));
    const prompt = formatReactionPrompt(reaction.emoji, reacted.value.contentText);
    const events = yield* pi.startTurn(sessionId, prompt);
    return Option.some<StartedReaction>({ sessionId, modelId, events });
  });

  const deliverReaction = Effect.fnUntraced(
    function* (reaction: InboundReaction, { sessionId, modelId, events }: StartedReaction) {
      const { channelId, messageId } = reaction;
      yield* Effect.annotateCurrentSpan({
        "beansie.session_id": sessionId,
        "beansie.model": modelId ?? "unknown",
      });
      yield* Effect.logInfo("Discord reaction turn started", {
        model: modelId,
        emoji: reaction.emoji,
      });
      const [duration, outcome] = yield* Effect.timed(
        streamReply(
          {
            channelId,
            replyTo: messageId,
            statusTarget: { channelId, messageId },
            replyMessageId: null,
            events,
          },
          reactionRecorder(channelId, sessionId),
        ),
      );
      yield* annotateOutcome(outcome);
      yield* Effect.logInfo("Discord reaction turn finished", {
        model: modelId,
        outcome,
        durationMs: Math.round(Duration.toMillis(duration)),
      });
    },
    (effect, _reaction, { sessionId }) => Effect.annotateLogs(effect, { sessionId }),
  );

  const runReaction = (reaction: InboundReaction): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* hasRecovered.await;
      const started = yield* sessions.withLock(reaction.channelId, admitReaction(reaction));
      if (Option.isNone(started)) {
        return;
      }
      yield* deliverReaction(reaction, started.value);
    }).pipe(
      Effect.scoped,
      Effect.catch((error) => {
        if (isShutdown(error)) {
          return Effect.void;
        }
        return Effect.logError("Discord reaction turn could not start", errorForLog(error)).pipe(
          Effect.andThen(react(reaction, "failed")),
        );
      }),
      messageLogs(reaction.messageId, reaction.channelId),
      Effect.provide(services),
      reactionSpan(reaction),
    );

  const handleReaction = Effect.fnUntraced(function* (reaction: InboundReaction) {
    if (!isAllowedReaction(policy, reaction)) {
      return;
    }
    if (Option.isNone(yield* captureConnection)) {
      yield* Effect.logDebug("Ignoring a Discord reaction replayed while reconnecting");
      return;
    }
    yield* runReaction(reaction);
  });

  const setConnection = (state: ConnectionState) =>
    connectionLock.withPermits(1)(
      Effect.sync(() => {
        generation += 1;
        caughtUpChannels.clear();
        isReconnecting = state === "reconnecting";
      }),
    );

  const completeDeletedTurn = (turn: DiscordTurn, reason: string) =>
    Effect.logWarning(reason).pipe(
      Effect.andThen(
        sessions.reconcileClaim(turn.discordChannelId, turn.sessionId, turn.discordMessageId),
      ),
      Effect.andThen(db.completeTurn(turn.discordMessageId, "message_deleted")),
    );

  const fetchTurnMessage = (turn: DiscordTurn) =>
    retryRecovery(transport.fetchMessage(turn.discordChannelId, turn.discordMessageId)).pipe(
      Effect.asSome,
      Effect.catchIf(isUnavailable, () =>
        completeDeletedTurn(turn, "Skipping an unfinished turn: its message is gone").pipe(
          Effect.as(Option.none<FetchedMessage>()),
        ),
      ),
    );

  const fetchScheduledChannel = (turn: DiscordTurn) =>
    retryRecovery(transport.fetchChannel(turn.discordChannelId)).pipe(
      Effect.asSome,
      Effect.catchIf(isUnavailable, () =>
        completeDeletedTurn(
          turn,
          "Skipping an unfinished scheduled turn: its channel is gone",
        ).pipe(Effect.as(Option.none<DiscordChannel>())),
      ),
    );

  const isStillAllowed = Effect.fnUntraced(function* (message: FetchedMessage) {
    const isForkPrompt = message.author.id === (yield* transport.botUserId);
    if (!isForkPrompt && !isAllowedMessage(policy, message)) {
      return false;
    }
    return yield* checkAttachmentLimits(message).pipe(
      Effect.as(true),
      Effect.catchTag("RequestRejected", () => Effect.succeed(false)),
    );
  });

  const readmitTurn = Effect.fnUntraced(function* (
    fetched: FetchedMessage | null,
    target: TurnTarget,
  ) {
    const resumed = yield* resumeSubmittedTurn(target);
    if (Option.isSome(resumed)) {
      return resumed;
    }
    if (fetched === null || (yield* isStillAllowed(fetched))) {
      yield* sessions.syncWorkspace(target.message.channel, target.sessionId);
      return Option.some(yield* startTurn(target));
    }
    yield* sessions.reconcileClaim(target.message.channel.id, target.sessionId, target.message.id);
    yield* Effect.logWarning("Skipping an unfinished turn: its message is no longer allowed");
    yield* db.completeTurn(target.message.id, "disallowed");
    return Option.none<StartedTurn>();
  });

  const resumeTurn = Effect.fnUntraced(function* (
    turn: DiscordTurn,
    message: TurnMessage,
    fetched: FetchedMessage | null,
    delivery: TurnDelivery,
    admitted: Deferred.Deferred<void>,
  ) {
    const { sessionId, replyMessageId } = turn;
    const readmit = Effect.gen(function* () {
      const info = yield* pi.getSession(sessionId);
      const modelId = Option.isSome(info) ? info.value.modelId : null;
      return yield* sessions.withLock(
        message.channel.id,
        readmitTurn(fetched, {
          message,
          sessionId,
          modelId,
          replyMessageId,
          generation: null,
          delivery,
        }),
      );
    });
    const started = yield* retryRecovery(readmit).pipe(
      Effect.tapError((error) => {
        if (
          Schema.is(RequestRejected)(error) ||
          (Schema.is(PiDurableError)(error) && error.operation === "syncBoundWorkspace")
        ) {
          return replyFailure(message, delivery, error).pipe(Effect.catch(logUnsentNotice));
        }
        return Effect.void;
      }),
    );
    yield* Deferred.succeed(admitted, undefined);
    if (Option.isSome(started)) {
      yield* deliver(started.value);
    }
  }, Effect.scoped);

  const abandonTurn = (turn: DiscordTurn, failure: string) => (error: Error) => {
    const logged = Effect.logError(failure, errorForLog(error));
    if (isShutdown(error)) {
      return logged;
    }
    return logged.pipe(
      Effect.andThen(
        sessions.reconcileClaim(turn.discordChannelId, turn.sessionId, turn.discordMessageId),
      ),
      Effect.andThen(db.completeTurn(turn.discordMessageId, "recovery_failed")),
      Effect.catch((error_) =>
        Effect.logError("Could not settle an abandoned turn", errorForLog(error_)),
      ),
    );
  };

  const alertStatusTarget = (messageId: string): MessageTarget | null => {
    if (discord.alertsChannelId === undefined) {
      return null;
    }
    return { channelId: discord.alertsChannelId, messageId };
  };

  const resolveRecovery = Effect.fnUntraced(function* (turn: DiscordTurn) {
    const scheduled = yield* retryRecovery(db.getScheduledJobByMessage(turn.discordMessageId));
    if (Option.isSome(scheduled)) {
      const channel = yield* fetchScheduledChannel(turn);
      if (Option.isNone(channel)) {
        return Option.none<RecoveredTurn>();
      }
      const message: TurnMessage = {
        id: turn.discordMessageId,
        channel: channel.value,
        content: scheduled.value.prompt,
        createdTimestamp: DateTime.toEpochMillis(
          scheduled.value.lastRunAt ?? scheduled.value.updatedAt,
        ),
        attachments: [],
      };
      return Option.some<RecoveredTurn>({
        message,
        fetched: null,
        delivery: {
          replyTo: null,
          statusTarget: alertStatusTarget(turn.discordMessageId),
          catchUp: false,
        },
      });
    }
    const fetched = yield* fetchTurnMessage(turn);
    if (Option.isNone(fetched)) {
      return Option.none<RecoveredTurn>();
    }
    return Option.some<RecoveredTurn>({
      message: fetched.value,
      fetched: fetched.value,
      delivery: defaultDelivery(fetched.value),
    });
  });

  const recoverTurn = (turn: DiscordTurn) =>
    Effect.gen(function* () {
      const resolved = yield* resolveRecovery(turn);
      if (Option.isNone(resolved)) {
        return;
      }
      const { message, fetched, delivery } = resolved.value;
      const admitted = yield* Deferred.make<void>();
      yield* resumeTurn(turn, message, fetched, delivery, admitted).pipe(
        Effect.catch(abandonTurn(turn, "Could not resume an unfinished turn")),
        turnSpan(turn.discordMessageId, turn.discordChannelId, true),
        Effect.ensuring(Deferred.succeed(admitted, undefined)),
        Effect.forkIn(scope),
      );
      yield* Deferred.await(admitted);
    }).pipe(
      Effect.catch(abandonTurn(turn, "Could not recover an unfinished turn")),
      messageLogs(turn.discordMessageId, turn.discordChannelId),
      Effect.provide(services),
    );

  const recoverTurns = Effect.gen(function* () {
    const turns = yield* db.listUnfinishedTurns();
    if (turns.length > 0) {
      yield* Effect.logInfo("Recovering unfinished Discord turns", { count: turns.length });
    }
    yield* Effect.forEach(turns, recoverTurn, { discard: true });
    return true;
  }).pipe(
    Effect.catch((error) =>
      Effect.logError("Could not list unfinished Discord turns", errorForLog(error)).pipe(
        Effect.as(false),
      ),
    ),
    Effect.ensuring(hasRecovered.open),
  );

  return {
    handleMessage,
    handleReaction,
    runTurn,
    runTurnWithOutcome,
    recoverTurns,
    setConnection,
  };
});

export class DiscordRouter extends Context.Service<
  DiscordRouter,
  {
    readonly handleMessage: (message: InboundMessage) => Effect.Effect<void>;
    readonly handleReaction: (reaction: InboundReaction) => Effect.Effect<void>;
    readonly runTurn: (message: TurnMessage) => Effect.Effect<void>;
    readonly runTurnWithOutcome: (
      message: TurnMessage,
      delivery?: TurnDelivery,
    ) => Effect.Effect<RunOutcome>;
    readonly recoverTurns: Effect.Effect<boolean>;
    readonly setConnection: (state: ConnectionState) => Effect.Effect<void>;
  }
>()("@beansie/server/discord/DiscordRouter") {
  static readonly layer = Layer.effect(DiscordRouter, makeDiscordRouter);
}
