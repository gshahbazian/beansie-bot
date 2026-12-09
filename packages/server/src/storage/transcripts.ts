import {
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Order,
  Path,
  Schema,
  Semaphore,
} from "effect";

import { AppConfig } from "../config.ts";
import { errorForLog } from "../logging.ts";
import { MessageRecord } from "./message-record.ts";

const DAILY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/u;
const NEWLINE_BYTE = 0x0a;
const encoder = new TextEncoder();

const TranscriptLine = Schema.fromJsonString(MessageRecord);
const encodeLine = Schema.encodeEffect(TranscriptLine);
const decodeLine = Schema.decodeUnknownEffect(TranscriptLine);
const decodeTimestamp = Schema.decodeUnknownEffect(Schema.DateTimeUtcFromString);

const byCreatedAt = Order.combine(
  Order.mapInput(DateTime.Order, (entry: MessageRecord) => entry.createdAt),
  Order.mapInput(Order.BigInt, (entry: MessageRecord) => BigInt(entry.discordMessageId)),
);

export class TranscriptError extends Schema.TaggedError<TranscriptError>()("TranscriptError", {
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

const toTranscriptError = (operation: string, context = operation) =>
  Effect.mapError((cause: Error) => {
    if (cause instanceof TranscriptError) {
      return cause;
    }
    return new TranscriptError({
      operation,
      message: `${context} failed: ${cause.message}`,
      cause,
    });
  });

const dailyFileName = (timestamp: DateTime.Utc) => `${DateTime.formatIsoDateUtc(timestamp)}.jsonl`;

const needsLeadingNewline = Effect.fnUntraced(function* (file: FileSystem.File) {
  const info = yield* file.stat;
  if (info.size === 0n) {
    return false;
  }
  yield* file.seek(info.size - 1n, "start");
  const lastByte = new Uint8Array(1);
  const bytesRead = yield* file.read(lastByte);
  return bytesRead > 0n && lastByte[0] !== NEWLINE_BYTE;
});

const makeTranscripts = Effect.gen(function* () {
  const { dataDir } = yield* AppConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const directory = path.join(dataDir, "transcripts");
  const fileLock = yield* Semaphore.make(1);

  const appendLine = Effect.fnUntraced(function* (fileName: string, line: string) {
    yield* fs.makeDirectory(directory, { recursive: true });
    const file = yield* fs.open(path.join(directory, fileName), { flag: "a+" });
    const prefix = (yield* needsLeadingNewline(file)) ? "\n" : "";
    yield* file.writeAll(encoder.encode(`${prefix}${line}\n`));
    yield* file.sync;
  }, Effect.scoped);

  const readDailyFile = Effect.fnUntraced(function* (fileName: string) {
    const file = path.join(directory, fileName);
    const content = yield* fileLock.withPermit(fs.readFileString(file));

    const entries: Array<MessageRecord> = [];
    const lines = content.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const text = lines[index];
      if (text === undefined || text === "") {
        continue;
      }
      const decoded = yield* decodeLine(text).pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            "Skipping a corrupt transcript line",
            { file, line: index + 1 },
            errorForLog(error),
          ).pipe(Effect.as(undefined)),
        ),
      );
      if (decoded !== undefined) {
        entries.push(decoded);
      }
    }

    return entries;
  });

  const append = Effect.fn("Transcripts.append")(function* (entry: MessageRecord) {
    const line = yield* encodeLine(entry);
    yield* fileLock.withPermit(
      Effect.uninterruptible(appendLine(dailyFileName(entry.createdAt), line)),
    );
  }, toTranscriptError("append"));

  const readSince = Effect.fn("Transcripts.readSince")(function* (sinceIsoTimestamp: string) {
    const since = yield* decodeTimestamp(sinceIsoTimestamp);
    const allFiles = yield* fs
      .readDirectory(directory)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));

    const firstFile = dailyFileName(since);
    const fileNames = allFiles.filter((name) => DAILY_FILE.test(name) && name >= firstFile);
    const entries = yield* Effect.forEach(fileNames, readDailyFile);

    const lastById = new Map(entries.flat().map((entry) => [entry.discordMessageId, entry]));
    return [...lastById.values()]
      .filter((entry) => DateTime.isGreaterThanOrEqualTo(entry.createdAt, since))
      .toSorted(byCreatedAt);
  }, toTranscriptError("readSince"));

  return { append, readSince };
});

export class Transcripts extends Context.Service<
  Transcripts,
  {
    readonly append: (entry: MessageRecord) => Effect.Effect<void, TranscriptError>;
    readonly readSince: (
      sinceIsoTimestamp: string,
    ) => Effect.Effect<ReadonlyArray<MessageRecord>, TranscriptError>;
  }
>()("@beansie/server/storage/Transcripts") {
  static readonly layer = Layer.effect(Transcripts, makeTranscripts);
}
