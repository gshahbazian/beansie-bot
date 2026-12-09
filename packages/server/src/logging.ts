import { Console, DateTime, Effect, FileSystem, Logger, Path } from "effect";

import { AppConfig } from "./config.ts";
import { redactSecrets } from "./redact.ts";

const DAILY_FILE = /^(?<day>\d{4}-\d{2}-\d{2})\.jsonl$/u;
const FLUSH_WINDOW = "1 second";
const MAX_ERROR_LENGTH = 200;
const RETENTION_DAYS = 14;

interface LogLine {
  readonly day: string;
  readonly json: string;
}

const dailyJson = Logger.make((options): LogLine => ({
  day: options.date.toISOString().slice(0, 10),
  json: Logger.formatJson.log(options),
}));

export const errorForLog = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  const [firstLine = ""] = redactSecrets(message).split("\n", 1);
  if (firstLine.length <= MAX_ERROR_LENGTH) {
    return firstLine;
  }
  return `${firstLine.slice(0, MAX_ERROR_LENGTH)}...`;
};

const makeFileLogger = Effect.gen(function* () {
  const { dataDir } = yield* AppConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const directory = path.join(dataDir, "logs");
  let prunedDay: string | undefined;

  const pruneOldFiles = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const today = DateTime.formatIsoDateUtc(now);
    if (today === prunedDay) {
      return;
    }
    const oldestDay = DateTime.formatIsoDateUtc(DateTime.subtract(now, { days: RETENTION_DAYS }));
    const fileNames = yield* fs.readDirectory(directory);
    const expired = fileNames.filter((name) => {
      const day = DAILY_FILE.exec(name)?.groups?.["day"];
      return day !== undefined && day < oldestDay;
    });
    yield* Effect.forEach(expired, (name) => fs.remove(path.join(directory, name)));
    prunedDay = today;
  });

  const appendLines = Effect.fnUntraced(function* (lines: ReadonlyArray<LogLine>) {
    for (const [day, entries] of Map.groupBy(lines, (line) => line.day)) {
      const content = entries.map(({ json }) => `${json}\n`).join("");
      yield* fs.writeFileString(path.join(directory, `${day}.jsonl`), content, { flag: "a" });
    }
    yield* pruneOldFiles;
  });

  yield* fs.makeDirectory(directory, { recursive: true });
  return yield* Logger.batched(dailyJson, {
    window: FLUSH_WINDOW,
    flush: (lines) =>
      appendLines(lines).pipe(
        Effect.catch((error) => Console.error(`Could not write log files: ${error.message}`)),
      ),
  });
});

export const LogFilesLive = Logger.layer([Logger.defaultLogger, makeFileLogger]);
