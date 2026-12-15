import { Effect, Latch, Option, Ref, Schedule, Stream } from "effect";

import { errorForLog } from "../logging.ts";
import { PiDurableError, TurnEvent } from "../runtime/pi-durable.ts";
import type { TurnImage } from "../runtime/pi-durable.ts";
import {
  appendNotice,
  completedBlocks,
  formatErrorNotice,
  formatPreview,
  formatReply,
  isSilentReply,
  mayBecomeSilentReply,
} from "./format.ts";
import { DiscordError, DiscordTransport, isUnavailable } from "./transport.ts";
import type { DbError } from "../storage/gateway-db.ts";
import type { TranscriptError } from "../storage/transcripts.ts";
import type { ReplyPart } from "./format.ts";
import type { OutboundMessage, SentMessage } from "./transport.ts";

const MIN_EDIT_INTERVAL = "800 millis";
const TYPING_INTERVAL = "8 seconds";
const DELIVERY_RETRIES = 10;
const DELIVERY_BACKOFF = Schedule.min([
  Schedule.exponential("500 millis"),
  Schedule.spaced("30 seconds"),
]);

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const IMAGE_UPLOAD_RETRIES = 2;

const REACTIONS = {
  admitted: "👀",
  working: "⚙️",
  completed: "✅",
  failed: "❌",
  forked: "🌿",
  caughtUp: "📥",
} as const;

export type TurnOutcome = "completed" | "stopped" | "failed" | "interrupted";

export interface MessageTarget {
  readonly channelId: string;
  readonly messageId: string;
}

export interface ReplyTurn {
  readonly channelId: string;
  readonly replyTo: string | null;
  readonly statusTarget: MessageTarget | null;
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

export const retryDelivery = <A, E, R>(write: Effect.Effect<A, E, R>) =>
  Effect.retry(write, {
    while: (error) => error instanceof DiscordError && error.reason === "request_failed",
    schedule: DELIVERY_BACKOFF,
    times: DELIVERY_RETRIES,
  });

const isRetryableImageUpload = (error: unknown) =>
  error instanceof DiscordError && error.reason === "request_failed";

const fileSize = (content: string | Uint8Array) =>
  typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength;

const imagesWithinBudget = (part: ReplyPart, images: ReadonlyArray<TurnImage>) => {
  let used = part.files.reduce((total, file) => total + fileSize(file.content), 0);
  const fitting: Array<{ readonly name: string; readonly content: Uint8Array }> = [];
  for (const image of images) {
    if (used + image.data.byteLength > MAX_UPLOAD_BYTES) {
      continue;
    }
    used += image.data.byteLength;
    fitting.push({ name: image.name, content: image.data });
  }
  return fitting;
};

export const withReplyTo = (payload: OutboundMessage, replyTo: string | null): OutboundMessage => {
  if (replyTo === null) {
    return payload;
  }
  return { ...payload, replyTo };
};

export const react = Effect.fnUntraced(function* (
  target: MessageTarget | null,
  reaction: keyof typeof REACTIONS,
) {
  if (target === null) {
    return;
  }
  const transport = yield* DiscordTransport;
  yield* transport
    .addReaction(target.channelId, target.messageId, REACTIONS[reaction])
    .pipe(Effect.catch((error) => Effect.logDebug("Could not react", errorForLog(error))));
});

const clearProgress = Effect.fnUntraced(function* (target: MessageTarget | null) {
  if (target === null) {
    return;
  }
  const transport = yield* DiscordTransport;
  yield* Effect.forEach([REACTIONS.admitted, REACTIONS.working], (emoji) =>
    Effect.ignore(transport.removeReaction(target.channelId, target.messageId, emoji)),
  );
});

export const streamTurn = Effect.fn("streamTurn")(function* (
  turn: ReplyTurn,
  recorder: TurnRecorder,
) {
  const { channelId, replyTo, statusTarget } = turn;
  const transport = yield* DiscordTransport;
  const replyId = yield* Ref.make(turn.replyMessageId);
  const preview = yield* Ref.make<Preview>({ text: "", replaceNext: false });
  const previewChanged = yield* Latch.make();
  const shownPreview = yield* Ref.make("");
  const hasUsedTools = yield* Ref.make(false);
  const images = yield* Ref.make<ReadonlyArray<TurnImage>>([]);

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
    const sent = yield* transport.sendMessage(channelId, withReplyTo(payload, replyTo));
    yield* Ref.set(replyId, sent.id);
    yield* recorder.replyCreated(sent.id);
    return sent;
  }, Effect.uninterruptible);

  const flushPreview = Effect.gen(function* () {
    yield* previewChanged.await;
    yield* previewChanged.close;
    const { text } = yield* Ref.get(preview);
    if (mayBecomeSilentReply(text)) {
      return;
    }
    const content = formatPreview(completedBlocks(text));
    if (content === "" || content === (yield* Ref.get(shownPreview))) {
      return;
    }
    yield* writeReply({ content });
    yield* Ref.set(shownPreview, content);
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not update the reply preview", errorForLog(error)).pipe(
        Effect.andThen(previewChanged.open),
      ),
    ),
    Effect.andThen(Effect.sleep(MIN_EDIT_INTERVAL)),
    Effect.forever,
  );

  const keepTyping = transport
    .sendTyping(channelId)
    .pipe(Effect.ignore, Effect.repeat(Schedule.spaced(TYPING_INTERVAL)));

  const replaceOnNextDelta = Ref.update(preview, ({ text }) => ({ text, replaceNext: true }));

  const showToolUse = Effect.gen(function* () {
    yield* replaceOnNextDelta;
    if (!(yield* Ref.getAndSet(hasUsedTools, true))) {
      yield* react(statusTarget, "working");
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
    ToolResult: ({ images: produced = [] }) =>
      Ref.update(images, (collected) => [...collected, ...produced]),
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

  const deliverPart = Effect.fnUntraced(function* <E>(
    part: ReplyPart,
    attached: ReadonlyArray<TurnImage>,
    write: (payload: OutboundMessage) => Effect.Effect<SentMessage, E>,
  ) {
    const imageFiles = imagesWithinBudget(part, attached);
    if (imageFiles.length === 0) {
      return yield* retryDelivery(write(part));
    }
    const withImages = { ...part, files: [...part.files, ...imageFiles] };
    return yield* write(withImages).pipe(
      Effect.retry({
        while: isRetryableImageUpload,
        schedule: DELIVERY_BACKOFF,
        times: IMAGE_UPLOAD_RETRIES,
      }),
      Effect.catchIf(
        (error) => error instanceof DiscordError && error.reason !== "unavailable",
        (error) =>
          Effect.logWarning(
            "Could not upload screenshots, sending the reply without them",
            errorForLog(error),
          ).pipe(Effect.andThen(retryDelivery(write(part)))),
      ),
    );
  });

  const deliverAnswer = Effect.fnUntraced(function* (entryId: string, text: string) {
    const parts = formatReply(text);
    const [first, ...rest] = parts;
    if (first === undefined) {
      return;
    }
    const attached = yield* Ref.get(images);
    const lastIndex = parts.length - 1;
    const imagesFor = (index: number) => (index === lastIndex ? attached : []);
    const reply = yield* deliverPart(first, imagesFor(0), writeReply);
    yield* recorder.replyDelivered({
      messageId: reply.id,
      createdTimestamp: reply.createdTimestamp,
      entryId,
      contentText: first.recordedText,
    });
    for (const [offset, part] of rest.entries()) {
      const sent = yield* deliverPart(part, imagesFor(offset + 1), (payload) =>
        transport.sendMessage(channelId, payload),
      );
      yield* recorder.replyDelivered({
        messageId: sent.id,
        createdTimestamp: sent.createdTimestamp,
        entryId,
        contentText: part.recordedText,
      });
    }
  });

  const withdrawReply = Effect.gen(function* () {
    const existing = yield* Ref.getAndSet(replyId, null);
    if (existing === null) {
      return;
    }
    yield* retryDelivery(transport.deleteMessage(channelId, existing)).pipe(
      Effect.catchIf(isUnavailable, () => Effect.void),
    );
  });

  const endWithNotice = Effect.fnUntraced(function* (notice: string, standalone: string) {
    const { text } = yield* Ref.get(preview);
    if (text.trim() === "" || mayBecomeSilentReply(text)) {
      return yield* retryDelivery(writeReply({ content: standalone }));
    }
    yield* retryDelivery(writeReply({ content: appendNotice(text, notice) }));
  });

  const finishUnanswered = Effect.fnUntraced(function* (error: PiDurableError) {
    if (error.reason === "harness_closed") {
      return "interrupted" as const;
    }
    if (error.reason === "turn_aborted") {
      yield* endWithNotice("_(stopped)_", "Stopped.");
      yield* clearProgress(statusTarget);
      return "stopped" as const;
    }
    yield* Effect.logWarning("Discord turn failed", { reason: error.reason }, errorForLog(error));
    const notice = formatErrorNotice(error.message);
    yield* endWithNotice(notice, notice);
    yield* react(statusTarget, "failed");
    yield* clearProgress(statusTarget);
    return "failed" as const;
  });

  yield* react(statusTarget, "admitted");
  const settled = yield* settle.pipe(Effect.catchTag("PiDurableError", Effect.succeed));
  if (settled instanceof PiDurableError) {
    return yield* finishUnanswered(settled);
  }
  if (isSilentReply(settled.text)) {
    yield* withdrawReply;
  } else {
    yield* deliverAnswer(settled.entryId, settled.text);
  }
  yield* react(statusTarget, "completed");
  yield* clearProgress(statusTarget);
  return "completed" as const;
});
