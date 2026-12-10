import {
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { AppConfig } from "../config.ts";

export const LONG_TERM_FILES = ["MEMORY.md", "projects.md", "environment.md"] as const;
export const SHORT_TERM_FILE = "short-term.md";
export const MEMORY_FILES = [...LONG_TERM_FILES, SHORT_TERM_FILE] as const;

export type MemoryFile = (typeof MEMORY_FILES)[number];
export type MemoryFiles = Readonly<Record<MemoryFile, string>>;

export const LONG_TERM_LIMITS = { maxLines: 250, maxBytes: 16_384 } as const;
export const SHORT_TERM_LIMITS = { maxLines: 150, maxBytes: 8192 } as const;
export const MAX_TOTAL_BYTES = 24_000;

const TRUNCATED = "[truncated]";
const BOT_NAME = "beansie-bot";
const BOT_EMAIL = "beansie-bot@local";

const TITLES: MemoryFiles = {
  "MEMORY.md": "Memory",
  "projects.md": "Projects",
  "environment.md": "Environment",
  "short-term.md": "Short-Term Memory",
};

const encoder = new TextEncoder();

export interface MemorySnapshot {
  readonly files: MemoryFiles;
  readonly prompt: MemoryFiles;
  readonly fingerprint: string;
}

export interface ShortTermNote {
  readonly note: string;
  readonly section?: string | undefined;
}

export class MemoryError extends Schema.TaggedError<MemoryError>()("MemoryError", {
  reason: Schema.Literals(["over_budget", "invalid_note", "io_failed", "git_failed"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const byteLength = (text: string) => encoder.encode(text).length;

export const lineCount = (text: string) => {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body === "" ? 0 : body.split("\n").length;
};

export const limitsOf = (file: MemoryFile) =>
  file === SHORT_TERM_FILE ? SHORT_TERM_LIMITS : LONG_TERM_LIMITS;

const sliceBytes = (text: string, maxBytes: number) => {
  let used = 0;
  let result = "";
  for (const char of text) {
    const size = byteLength(char);
    if (used + size > maxBytes) {
      break;
    }
    used += size;
    result += char;
  }
  return result;
};

const truncate = (text: string, maxLines: number, maxBytes: number) => {
  const body = text.trimEnd();
  if (lineCount(body) <= maxLines && byteLength(body) <= maxBytes) {
    return body;
  }
  const markerBytes = byteLength(TRUNCATED);
  if (maxLines <= 0 || maxBytes < markerBytes) {
    return "";
  }
  const allowedLines = maxLines - 1;
  const allowedBytes = maxBytes - byteLength(`\n${TRUNCATED}`);
  if (allowedLines <= 0 || allowedBytes <= 0) {
    return TRUNCATED;
  }
  let clipped = body.split("\n").slice(0, allowedLines).join("\n");
  if (byteLength(clipped) > allowedBytes) {
    clipped = sliceBytes(clipped, allowedBytes);
  }
  return clipped === "" ? TRUNCATED : `${clipped}\n${TRUNCATED}`;
};

const toFiles = (read: (file: MemoryFile) => string): MemoryFiles => ({
  "MEMORY.md": read("MEMORY.md"),
  "projects.md": read("projects.md"),
  "environment.md": read("environment.md"),
  "short-term.md": read("short-term.md"),
});

export const capForPrompt = (files: MemoryFiles): MemoryFiles => {
  let remaining = MAX_TOTAL_BYTES;
  return toFiles((file) => {
    const { maxLines, maxBytes } = limitsOf(file);
    const text = truncate(files[file], maxLines, Math.min(maxBytes, remaining));
    remaining = Math.max(remaining - byteLength(text), 0);
    return text;
  });
};

export const budgetViolation = (
  files: MemoryFiles,
  checkedFiles: ReadonlyArray<MemoryFile> = MEMORY_FILES,
) => {
  for (const file of checkedFiles) {
    const { maxLines, maxBytes } = limitsOf(file);
    const lines = lineCount(files[file]);
    if (lines > maxLines) {
      return Option.some(`${file} would have ${lines} lines (limit ${maxLines})`);
    }
    const bytes = byteLength(files[file]);
    if (bytes > maxBytes) {
      return Option.some(`${file} would be ${bytes} bytes (limit ${maxBytes})`);
    }
  }
  const total = MEMORY_FILES.reduce((sum, file) => sum + byteLength(files[file]), 0);
  if (total > MAX_TOTAL_BYTES) {
    return Option.some(`memory would total ${total} bytes (limit ${MAX_TOTAL_BYTES})`);
  }
  return Option.none<string>();
};

const isHeading = (line: string) => line.startsWith("## ");

export const addShortTermNote = (current: string, entry: string, section: string | undefined) => {
  const lines = current.trimEnd().split("\n");
  if (section === undefined) {
    const firstHeading = lines.findIndex(isHeading);
    if (firstHeading === -1) {
      return `${[...lines, entry].join("\n")}\n`;
    }
    const before = lines.slice(0, firstHeading);
    while (before.length > 0 && before.at(-1)?.trim() === "") {
      before.pop();
    }
    return `${[...before, entry, "", ...lines.slice(firstHeading)].join("\n")}\n`;
  }

  const heading = `## ${section}`;
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start === -1) {
    return `${[...lines, "", heading, entry].join("\n")}\n`;
  }
  const next = lines.findIndex((line, index) => index > start && isHeading(line));
  let end = next === -1 ? lines.length : next;
  while (end > start + 1 && lines[end - 1]?.trim() === "") {
    end -= 1;
  }
  return `${[...lines.slice(0, end), entry, ...lines.slice(end)].join("\n")}\n`;
};

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(Stream.decodeText, Stream.mkString);

const ioFailed = (operation: string) =>
  Effect.mapError(
    (cause: Error) =>
      new MemoryError({
        reason: "io_failed",
        message: `Memory ${operation} failed: ${cause.message}`,
        cause,
      }),
  );

const makeMemoryStore = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lock = yield* Semaphore.make(1);

  const fileOf = (file: string) => path.join(root, file);

  const git = (...args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make("git", ["-c", "commit.gpgsign=false", ...args], { cwd: root }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [collect(handle.stdout), collect(handle.stderr), handle.exitCode],
          { concurrency: "unbounded" },
        );
        if (exitCode !== 0) {
          return yield* new MemoryError({
            reason: "git_failed",
            message: `git ${args[0] ?? ""} exited with code ${exitCode}: ${stderr.trim()}`,
          });
        }
        return stdout.trim();
      }),
    ).pipe(
      Effect.catchTag("PlatformError", (cause) =>
        Effect.fail(
          new MemoryError({
            reason: "git_failed",
            message: `git ${args[0] ?? ""} failed: ${cause.message}`,
            cause,
          }),
        ),
      ),
    );

  const statKey = (file: MemoryFile) =>
    fs.stat(fileOf(file)).pipe(
      Effect.map((info) => {
        const mtime = Option.match(info.mtime, {
          onNone: () => 0,
          onSome: (date) => date.getTime(),
        });
        const ino = Option.getOrElse(info.ino, () => 0n);
        return `${file}:${mtime}:${info.size}:${ino}`;
      }),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(`${file}:missing`)),
      ioFailed(`stat of ${file}`),
    );

  const fingerprint = Effect.forEach(MEMORY_FILES, statKey).pipe(
    Effect.map((keys) => keys.join("|")),
  );

  const readFile = (file: MemoryFile) =>
    fs.readFileString(fileOf(file)).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")),
      ioFailed(`read of ${file}`),
    );

  const load = Effect.gen(function* () {
    const stamp = yield* fingerprint;
    const contents = yield* Effect.forEach(MEMORY_FILES, readFile);
    const files = toFiles((file) => contents[MEMORY_FILES.indexOf(file)] ?? "");
    return { files, prompt: capForPrompt(files), fingerprint: stamp } satisfies MemorySnapshot;
  });

  const writeAtomic = (file: string, content: string) =>
    Effect.gen(function* () {
      const target = fileOf(file);
      const temp = `${target}.tmp`;
      yield* fs.writeFileString(temp, content).pipe(
        Effect.andThen(fs.rename(temp, target)),
        Effect.onError(() => fs.remove(temp, { force: true }).pipe(Effect.ignore)),
      );
    }).pipe(ioFailed(`write of ${file}`));

  const seedFile = (file: MemoryFile) =>
    Effect.gen(function* () {
      if (yield* fs.exists(fileOf(file))) {
        return;
      }
      yield* writeAtomic(file, `# ${TITLES[file]}\n`);
    });

  const seedGitignore = Effect.gen(function* () {
    if (yield* fs.exists(fileOf(".gitignore"))) {
      return;
    }
    yield* writeAtomic(".gitignore", "*.tmp\n");
  });

  yield* fs
    .makeDirectory(path.join(root, "dream-log"), { recursive: true })
    .pipe(ioFailed("setup"));
  yield* seedGitignore.pipe(ioFailed("setup"));
  yield* Effect.forEach(MEMORY_FILES, seedFile, { discard: true }).pipe(ioFailed("setup"));
  const hasRepo = yield* fs.exists(path.join(root, ".git")).pipe(ioFailed("setup"));
  if (!hasRepo) {
    yield* git("init", "-q");
  }
  yield* fs.remove(path.join(root, ".git", "index.lock"), { force: true }).pipe(Effect.ignore);
  yield* git("config", "user.name", BOT_NAME);
  yield* git("config", "user.email", BOT_EMAIL);
  const hasHead = yield* git("rev-parse", "--verify", "HEAD").pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (!hasHead) {
    yield* git("add", "-A");
    yield* git("commit", "-q", "--no-verify", "-m", "chore(memory): initialize memory");
  }

  const ref = yield* Ref.make(yield* load);

  const refresh = Effect.gen(function* () {
    const next = yield* load;
    yield* Ref.set(ref, next);
    return next;
  });

  const snapshot = Effect.gen(function* () {
    const current = yield* Ref.get(ref);
    if ((yield* fingerprint) === current.fingerprint) {
      return current;
    }
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const latest = yield* Ref.get(ref);
        if ((yield* fingerprint) === latest.fingerprint) {
          return latest;
        }
        return yield* refresh;
      }),
    );
  });

  const writeFilesUnlocked = Effect.fnUntraced(function* (
    changes: Partial<MemoryFiles>,
    existing?: MemorySnapshot,
  ) {
    const current = existing ?? (yield* refresh);
    const files = { ...current.files, ...changes };
    const changedFiles = MEMORY_FILES.filter((file) => changes[file] !== undefined);
    const violation = budgetViolation(files, changedFiles);
    if (Option.isSome(violation)) {
      return yield* new MemoryError({ reason: "over_budget", message: violation.value });
    }
    for (const file of changedFiles) {
      const content = changes[file];
      if (content !== undefined && content !== current.files[file]) {
        yield* writeAtomic(file, content);
      }
    }
    return yield* refresh;
  });

  const commitAllUnlocked = Effect.fnUntraced(function* (message: string) {
    const status = yield* git("status", "--porcelain");
    if (status === "") {
      return Option.none<string>();
    }
    yield* git("add", "-A");
    yield* git("commit", "-q", "--no-verify", "-m", message);
    return Option.some(yield* git("rev-parse", "HEAD"));
  });

  const lockedStore: MemoryStoreLock = {
    root,
    refresh,
    git,
    writeFiles: (changes) => writeFilesUnlocked(changes),
    commitAll: commitAllUnlocked,
  };

  const withLock = <A, E, R>(run: (store: MemoryStoreLock) => Effect.Effect<A, E, R>) =>
    lock.withPermit(run(lockedStore));

  const writeFiles = (changes: Partial<MemoryFiles>) =>
    withLock((store) => store.writeFiles(changes));

  const appendShortTerm = Effect.fn("MemoryStore.appendShortTerm")(function* ({
    note,
    section,
  }: ShortTermNote) {
    const text = note.replaceAll(/\s+/gu, " ").trim();
    if (text === "") {
      return yield* new MemoryError({ reason: "invalid_note", message: "The note is blank." });
    }
    const heading = section
      ?.trim()
      .replace(/^#+\s*/u, "")
      .replaceAll(/\s+/gu, " ")
      .trim();
    const date = DateTime.formatIsoDateUtc(yield* DateTime.now);
    const entry = `- [${date}] ${text}`;
    return yield* withLock(() =>
      Effect.gen(function* () {
        const current = yield* refresh;
        const next = addShortTermNote(
          current.files[SHORT_TERM_FILE],
          entry,
          heading === "" ? undefined : heading,
        );
        return yield* writeFilesUnlocked({ [SHORT_TERM_FILE]: next }, current);
      }),
    );
  });

  const commitAll = (message: string) => withLock((store) => store.commitAll(message));

  return {
    root,
    snapshot,
    withLock,
    writeFiles,
    appendShortTerm,
    commitAll,
  };
});

export interface MemoryStoreLock {
  readonly root: string;
  readonly refresh: Effect.Effect<MemorySnapshot, MemoryError>;
  readonly git: (...args: ReadonlyArray<string>) => Effect.Effect<string, MemoryError>;
  readonly writeFiles: (
    changes: Partial<MemoryFiles>,
  ) => Effect.Effect<MemorySnapshot, MemoryError>;
  readonly commitAll: (message: string) => Effect.Effect<Option.Option<string>, MemoryError>;
}

export class MemoryStore extends Context.Service<
  MemoryStore,
  {
    readonly root: string;
    readonly snapshot: Effect.Effect<MemorySnapshot, MemoryError>;
    readonly withLock: <A, E, R>(
      run: (store: MemoryStoreLock) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly writeFiles: (
      changes: Partial<MemoryFiles>,
    ) => Effect.Effect<MemorySnapshot, MemoryError>;
    readonly appendShortTerm: (note: ShortTermNote) => Effect.Effect<MemorySnapshot, MemoryError>;
    readonly commitAll: (message: string) => Effect.Effect<Option.Option<string>, MemoryError>;
  }
>()("@beansie/server/memory/MemoryStore") {
  static readonly layerAt = (root: string) => Layer.effect(MemoryStore, makeMemoryStore(root));

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const { dataDir } = yield* AppConfig;
      const path = yield* Path.Path;
      return MemoryStore.layerAt(path.join(dataDir, "memory"));
    }),
  );
}
