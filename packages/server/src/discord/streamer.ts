import { Effect, Latch, Option, Ref, Schedule, Stream } from "effect";

import { errorForLog } from "../logging.ts";
import { PiDurableError, TurnEvent } from "../runtime/pi-durable.ts";
import { appendNotice, formatErrorNotice, formatPreview, formatReply } from "./format.ts";
import { DiscordError, DiscordTransport, isUnavailable } from "./transport.ts";
import type { DbError } from "../storage/gateway-db.ts";
import type { TranscriptError } from "../storage/transcripts.ts";
import type { OutboundMessage } from "./transport.ts";

const EDIT_INTERVAL = "800 millis";
const TYPING_INTERVAL = "8 seconds";
const DELIVERY_RETRIES = 10;
const DELIVERY_BACKOFF = Schedule.min([
  Schedule.exponential("500 millis"),
  Schedule.spaced("30 seconds"),
]);

const REACTIONS = {
  admitted: "👀",
  working: "⚙️",
  completed: "✅",
  failed: "❌",
  forked: "🌿",
  caughtUp: "📥",
} as const;

export type TurnOutcome = "completed" | "stopped" | "failed" | "interrupted";

export interface ReplyTurn {
  readonly channelId: string;
  readonly messageId: string;
  readonly replyMessageId: string | null;
  readonly events: Stream.Stream<TurnEvent, PiDurableError>;
}

export interface DeliveredReply {
  readonly messageId: string;
  readonly createdTimestamp: number;
  readonly entryId: string;
  readonly contentText: string;
}

export interface TurnRecorder {
  readonly accepted: (entryId: string) => Effect.Effect<void, DbError | TranscriptError>;
  readonly replyCreated: (messageId: string) => Effect.Effect<void, DbError>;
  readonly replyDelivered: (
    reply: DeliveredReply,
  ) => Effect.Effect<void, DbError | TranscriptError>;
}

interface Preview {
  readonly text: string;
  readonly replaceNext: boolean;
}

type MessageTarget = Pick<ReplyTurn, "channelId" | "messageId">;

export const retryDelivery = <A, E, R>(write: Effect.Effect<A, E, R>) =>
  Effect.retry(write, {
    while: (error) => error instanceof DiscordError && error.reason === "request_failed",
    schedule: DELIVERY_BACKOFF,
    times: DELIVERY_RETRIES,
  });

export const react = Effect.fnUntraced(function* (
  { channelId, messageId }: MessageTarget,
  reaction: keyof typeof REACTIONS,
) {
  const transport = yield* DiscordTransport;
  yield* transport
    .addReaction(channelId, messageId, REACTIONS[reaction])
    .pipe(Effect.catch((error) => Effect.logDebug("Could not react", errorForLog(error))));
});

const clearProgress = Effect.fnUntraced(function* ({ channelId, messageId }: MessageTarget) {
  const transport = yield* DiscordTransport;
  yield* Effect.forEach([REACTIONS.admitted, REACTIONS.working], (emoji) =>
    Effect.ignore(transport.removeReaction(channelId, messageId, emoji)),
  );
});

export const streamTurn = Effect.fn("streamTurn")(function* (
  turn: ReplyTurn,
  recorder: TurnRecorder,
) {
  const { channelId, messageId } = turn;
  const transport = yield* DiscordTransport;
  const replyId = yield* Ref.make(turn.replyMessageId);
  const preview = yield* Ref.make<Preview>({ text: "", replaceNext: false });
  const previewChanged = yield* Latch.make();
  const hasUsedTools = yield* Ref.make(false);

  const editReply = Effect.fnUntraced(function* (payload: OutboundMessage) {
    const existing = yield* Ref.get(replyId);
    if (existing === null) {
      return Option.none();
    }
    return yield* transport.editMessage(channelId, existing, payload).pipe(
      Effect.asSome,
      Effect.catchIf(isUnavailable, () => Effect.succeedNone),
    );
  });

  const writeReply = Effect.fnUntraced(function* (payload: OutboundMessage) {
    const edited = yield* editReply(payload);
    if (Option.isSome(edited)) {
      return edited.value;
    }
    const sent = yield* transport.sendMessage(channelId, { ...payload, replyTo: messageId });
    yield* Ref.set(replyId, sent.id);
    yield* recorder.replyCreated(sent.id);
    return sent;
  }, Effect.uninterruptible);

  const flushPreview = Effect.gen(function* () {
    yield* previewChanged.await;
    yield* previewChanged.close;
    const { text } = yield* Ref.get(preview);
    if (text.trim() !== "") {
      yield* writeReply({ content: formatPreview(text) });
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not update the reply preview", errorForLog(error)).pipe(
        Effect.andThen(previewChanged.open),
      ),
    ),
    Effect.andThen(Effect.sleep(EDIT_INTERVAL)),
    Effect.forever,
  );

  const keepTyping = transport
    .sendTyping(channelId)
    .pipe(Effect.ignore, Effect.repeat(Schedule.spaced(TYPING_INTERVAL)));

  const replaceOnNextDelta = Ref.update(preview, ({ text }) => ({ text, replaceNext: true }));

  const showToolUse = Effect.gen(function* () {
    yield* replaceOnNextDelta;
    if (!(yield* Ref.getAndSet(hasUsedTools, true))) {
      yield* react(turn, "working");
    }
  });

  const handleEvent = TurnEvent.$match({
    Accepted: ({ entryId }) => recorder.accepted(entryId),
    TextDelta: (delta) =>
      Ref.update(preview, ({ text, replaceNext }) => ({
        text: replaceNext ? delta.text : text + delta.text,
        replaceNext: false,
      })).pipe(Effect.andThen(previewChanged.open), Effect.asVoid),
    ThinkingDelta: () => Effect.void,
    ToolCall: () => showToolUse,
    ToolResult: () => Effect.void,
    CliToolUse: () => showToolUse,
    AttemptFailed: () => replaceOnNextDelta,
    Completed: () => Effect.void,
  });

  const settle = Effect.gen(function* () {
    yield* Effect.forkScoped(keepTyping);
    yield* Effect.forkScoped(flushPreview);
    const completed = yield* turn.events.pipe(
      Stream.tap(handleEvent),
      Stream.filter(TurnEvent.$is("Completed")),
      Stream.runHead,
    );
    return yield* Effect.fromOption(completed);
  }).pipe(
    Effect.scoped,
    Effect.catchTag("NoSuchElementError", () =>
      Effect.fail(
        new PiDurableError({
          operation: "streamTurn",
          reason: "turn_failed",
          message: "The turn ended without an answer",
        }),
      ),
    ),
  );

  const deliverAnswer = Effect.fnUntraced(function* (entryId: string, text: string) {
    const [first, ...rest] = formatReply(text);
    if (first === undefined) {
      return;
    }
    const reply = yield* retryDelivery(writeReply(first));
    yield* recorder.replyDelivered({
      messageId: reply.id,
      createdTimestamp: reply.createdTimestamp,
      entryId,
      contentText: first.recordedText,
    });
    for (const part of rest) {
      const sent = yield* retryDelivery(transport.sendMessage(channelId, part));
      yield* recorder.replyDelivered({
        messageId: sent.id,
        createdTimestamp: sent.createdTimestamp,
        entryId,
        contentText: part.recordedText,
      });
    }
  });

  const endWithNotice = Effect.fnUntraced(function* (notice: string, standalone: string) {
    const { text } = yield* Ref.get(preview);
    const content = text.trim() === "" ? standalone : appendNotice(text, notice);
    yield* retryDelivery(writeReply({ content }));
  });

  const finishUnanswered = Effect.fnUntraced(function* (error: PiDurableError) {
    if (error.reason === "harness_closed") {
      return "interrupted" as const;
    }
    if (error.reason === "turn_aborted") {
      yield* endWithNotice("_(stopped)_", "Stopped.");
      yield* clearProgress(turn);
      return "stopped" as const;
    }
    yield* Effect.logWarning("Discord turn failed", { reason: error.reason }, errorForLog(error));
    const notice = formatErrorNotice(error.message);
    yield* endWithNotice(notice, notice);
    yield* react(turn, "failed");
    yield* clearProgress(turn);
    return "failed" as const;
  });

  yield* react(turn, "admitted");
  const settled = yield* settle.pipe(Effect.catchTag("PiDurableError", Effect.succeed));
  if (settled instanceof PiDurableError) {
    return yield* finishUnanswered(settled);
  }
  yield* deliverAnswer(settled.entryId, settled.text);
  yield* react(turn, "completed");
  yield* clearProgress(turn);
  return "completed" as const;
});
