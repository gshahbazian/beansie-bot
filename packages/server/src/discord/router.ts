import { Context, Data, DateTime, Deferred, Duration, Effect, Latch, Layer, Option } from "effect";
import type { FileSystem, Path, Stream } from "effect";

import { AppConfig } from "../config.ts";
import { errorForLog } from "../logging.ts";
import { PiDurableError, PiDurableService } from "../runtime/pi-durable.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import { Transcripts } from "../storage/transcripts.ts";
import { isAllowedMessage } from "./access.ts";
import { buildUserInput, checkAttachmentLimits, describeMessage } from "./attachments.ts";
import { formatErrorNotice } from "./format.ts";
import { ChannelSessions } from "./sessions.ts";
import { react, retryDelivery, streamTurn } from "./streamer.ts";
import { DiscordTransport, isUnavailable } from "./transport.ts";
import type { TurnEvent } from "../runtime/pi-durable.ts";
import type { DiscordTurn } from "../storage/gateway-db.ts";
import type { MessageRecord } from "../storage/message-record.ts";
import type { DeliveredReply } from "./streamer.ts";
import type { FetchedMessage, InboundMessage, TurnMessage } from "./transport.ts";

interface TurnTarget {
  readonly message: TurnMessage;
  readonly sessionId: string;
  readonly modelId: string | null;
  readonly replyMessageId: string | null;
}

interface StartedTurn extends TurnTarget {
  readonly events: Stream.Stream<TurnEvent, PiDurableError>;
}

type Admission = Data.TaggedEnum<{
  readonly Skipped: Record<never, never>;
  readonly Started: { readonly turn: StartedTurn };
  readonly Failed: { readonly sessionId: string; readonly error: Error };
}>;

const Admission = Data.taggedEnum<Admission>();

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

const annotateOutcome = (outcome: string) => Effect.annotateCurrentSpan("beansie.outcome", outcome);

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

  const recorderFor = ({ message, sessionId }: TurnTarget) => {
    const shared = { discordChannelId: message.channel.id, sessionId };
    return {
      accepted: (entryId: string) =>
        recordMessage({
          ...shared,
          discordMessageId: message.id,
          entryId,
          role: "user",
          contentText: describeMessage(message),
          createdAt: DateTime.makeUnsafe(message.createdTimestamp),
        }),
      replyCreated: (replyMessageId: string) => db.setTurnReply(message.id, replyMessageId),
      replyDelivered: (reply: DeliveredReply) =>
        recordMessage({
          ...shared,
          discordMessageId: reply.messageId,
          entryId: reply.entryId,
          role: "assistant",
          contentText: reply.contentText,
          createdAt: DateTime.makeUnsafe(reply.createdTimestamp),
        }),
    };
  };

  const replyFailure = Effect.fnUntraced(function* (message: TurnMessage, error: Error) {
    yield* Effect.logError("Discord turn could not start", errorForLog(error));
    const notice = { content: formatErrorNotice(error.message), replyTo: message.id };
    yield* retryDelivery(transport.sendMessage(message.channel.id, notice));
    yield* react({ channelId: message.channel.id, messageId: message.id }, "failed");
  });

  const startTurn = Effect.fnUntraced(function* (target: TurnTarget) {
    const { message, sessionId } = target;
    const input = yield* buildUserInput(message);
    const events = yield* pi.startTurn(sessionId, input, { requestId: message.id });
    return { ...target, events } satisfies StartedTurn;
  });

  const admit = Effect.fnUntraced(function* (message: TurnMessage) {
    const { binding, modelId, isNewFork } = yield* sessions.resolve(message.channel);
    const { sessionId } = binding;
    const isNew = yield* db.admitTurn({
      discordMessageId: message.id,
      discordChannelId: message.channel.id,
      sessionId,
    });
    if (!isNew) {
      return Admission.Skipped();
    }

    if (isNewFork) {
      yield* react({ channelId: message.channel.id, messageId: message.id }, "forked");
    }
    return yield* startTurn({ message, sessionId, modelId, replyMessageId: null }).pipe(
      Effect.map((turn) => Admission.Started({ turn })),
      Effect.catch((error) =>
        Effect.succeed(
          isShutdown(error) ? Admission.Skipped() : Admission.Failed({ sessionId, error }),
        ),
      ),
    );
  });

  const failTurn = (message: TurnMessage, error: Error) =>
    replyFailure(message, error).pipe(
      Effect.catchIf(isUnavailable, () => Effect.void),
      Effect.andThen(db.completeTurn(message.id)),
      Effect.catch(logUnsentNotice),
    );

  const deliver = Effect.fnUntraced(
    function* (turn: StartedTurn) {
      const { message, modelId } = turn;
      yield* Effect.annotateCurrentSpan({
        "beansie.session_id": turn.sessionId,
        "beansie.model": modelId ?? "unknown",
      });
      yield* Effect.logInfo("Discord turn started", { model: modelId });
      const [duration, outcome] = yield* streamTurn(
        {
          channelId: message.channel.id,
          messageId: message.id,
          replyMessageId: turn.replyMessageId,
          events: turn.events,
        },
        recorderFor(turn),
      ).pipe(
        Effect.catchIf(isUnavailable, (error) =>
          Effect.logWarning("Discord reply has nowhere to go", errorForLog(error)).pipe(
            Effect.as("undeliverable" as const),
          ),
        ),
        Effect.tap((result) => {
          if (result === "interrupted") {
            return Effect.void;
          }
          return db.completeTurn(message.id);
        }),
        Effect.catch((error) =>
          Effect.logError("Discord reply could not be delivered", errorForLog(error)).pipe(
            Effect.as("undelivered" as const),
          ),
        ),
        Effect.timed,
      );
      yield* annotateOutcome(outcome);
      yield* Effect.logInfo("Discord turn finished", {
        model: modelId,
        outcome,
        durationMs: Math.round(Duration.toMillis(duration)),
      });
    },
    (effect, { sessionId }) => Effect.annotateLogs(effect, { sessionId }),
  );

  const runTurn = (message: TurnMessage) =>
    Effect.gen(function* () {
      yield* hasRecovered.await;
      yield* checkAttachmentLimits(message);
      const admission = yield* sessions.withLock(message.channel.id, admit(message));
      yield* Admission.$match(admission, {
        Skipped: () => annotateOutcome("skipped"),
        Started: ({ turn }) => deliver(turn),
        Failed: ({ sessionId, error }) =>
          failTurn(message, error).pipe(
            Effect.andThen(annotateOutcome("failed")),
            Effect.annotateLogs({ sessionId }),
          ),
      });
    }).pipe(
      Effect.scoped,
      Effect.catchTag("RequestRejected", (rejection) =>
        annotateOutcome("rejected").pipe(
          Effect.andThen(
            transport.sendMessage(message.channel.id, {
              content: rejection.message,
              replyTo: message.id,
            }),
          ),
        ),
      ),
      Effect.catch((error) => {
        if (isShutdown(error)) {
          return annotateOutcome("interrupted");
        }
        return annotateOutcome("failed").pipe(Effect.andThen(replyFailure(message, error)));
      }),
      Effect.catch(logUnsentNotice),
      Effect.asVoid,
      messageLogs(message.id, message.channel.id),
      Effect.provide(services),
      turnSpan(message.id, message.channel.id, false),
    );

  const handleMessage = Effect.fnUntraced(function* (message: InboundMessage) {
    const { channel } = message;
    if (channel === null || !isAllowedMessage(policy, message)) {
      return;
    }
    yield* runTurn({ ...message, channel });
  });

  const fetchTurnMessage = (turn: DiscordTurn) =>
    transport.fetchMessage(turn.discordChannelId, turn.discordMessageId).pipe(
      Effect.asSome,
      Effect.catchIf(isUnavailable, () =>
        Effect.logWarning("Skipping an unfinished turn: its message is gone").pipe(
          Effect.andThen(db.completeTurn(turn.discordMessageId)),
          Effect.as(Option.none<FetchedMessage>()),
        ),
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

  const readmitTurn = Effect.fnUntraced(function* (message: FetchedMessage, target: TurnTarget) {
    const resumed = yield* pi.resumeTurn(target.sessionId, message.id);
    if (Option.isSome(resumed)) {
      return Option.some<StartedTurn>({ ...target, events: resumed.value });
    }
    if (yield* isStillAllowed(message)) {
      return Option.some(yield* startTurn(target));
    }
    yield* Effect.logWarning("Skipping an unfinished turn: its message is no longer allowed");
    yield* db.completeTurn(message.id);
    return Option.none<StartedTurn>();
  });

  const resumeTurn = Effect.fnUntraced(function* (
    turn: DiscordTurn,
    message: FetchedMessage,
    admitted: Deferred.Deferred<void>,
  ) {
    const { sessionId, replyMessageId } = turn;
    const info = yield* pi.getSession(sessionId);
    const modelId = Option.isSome(info) ? info.value.modelId : null;
    const started = yield* sessions.withLock(
      message.channel.id,
      readmitTurn(message, { message, sessionId, modelId, replyMessageId }),
    );
    yield* Deferred.succeed(admitted, undefined);
    if (Option.isSome(started)) {
      yield* deliver(started.value);
    }
  }, Effect.scoped);

  const recoverTurn = (turn: DiscordTurn) =>
    Effect.gen(function* () {
      const message = yield* fetchTurnMessage(turn);
      if (Option.isNone(message)) {
        return;
      }
      const admitted = yield* Deferred.make<void>();
      yield* resumeTurn(turn, message.value, admitted).pipe(
        Effect.catch((error) =>
          Effect.logError("Could not resume an unfinished turn", errorForLog(error)),
        ),
        turnSpan(turn.discordMessageId, turn.discordChannelId, true),
        Effect.ensuring(Deferred.succeed(admitted, undefined)),
        Effect.forkIn(scope),
      );
      yield* Deferred.await(admitted);
    }).pipe(
      Effect.catch((error) =>
        Effect.logError("Could not recover an unfinished turn", errorForLog(error)),
      ),
      messageLogs(turn.discordMessageId, turn.discordChannelId),
      Effect.provide(services),
    );

  const recoverTurns = Effect.gen(function* () {
    const turns = yield* db.listUnfinishedTurns();
    if (turns.length > 0) {
      yield* Effect.logInfo("Recovering unfinished Discord turns", { count: turns.length });
    }
    yield* Effect.forEach(turns, recoverTurn, { discard: true });
  }).pipe(
    Effect.catch((error) =>
      Effect.logError("Could not list unfinished Discord turns", errorForLog(error)),
    ),
    Effect.ensuring(hasRecovered.open),
  );

  return { handleMessage, runTurn, recoverTurns };
});

export class DiscordRouter extends Context.Service<
  DiscordRouter,
  {
    readonly handleMessage: (message: InboundMessage) => Effect.Effect<void>;
    readonly runTurn: (message: TurnMessage) => Effect.Effect<void>;
    readonly recoverTurns: Effect.Effect<void>;
  }
>()("@beansie/server/discord/DiscordRouter") {
  static readonly layer = Layer.effect(DiscordRouter, makeDiscordRouter);
}
