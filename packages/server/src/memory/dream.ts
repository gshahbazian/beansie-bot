import {
  Cause,
  Context,
  Cron,
  DateTime,
  Effect,
  Fiber,
  FiberHandle,
  FileSystem,
  Function,
  Latch,
  Layer,
  Match,
  Option,
  Path,
  Ref,
  Result,
  Schedule,
  Schema,
  Semaphore,
  Stream,
} from "effect";

import { formatDuration } from "../alerts.ts";
import { AppConfig, DEFAULT_DREAM_SCHEDULE, parseDreamSchedule } from "../config.ts";
import { formatReply, MAX_MESSAGE_LENGTH } from "../discord/format.ts";
import { errorForLog } from "../logging.ts";
import { getPrompt, renderPrompt } from "../prompts.ts";
import { isCliModel } from "../runtime/cli-providers/shared.ts";
import { completeText } from "../runtime/complete-text.ts";
import { BackendRouter } from "../runtime/models.ts";
import { PiDurableService } from "../runtime/pi-durable.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import {
  budgetViolation,
  LONG_TERM_LIMITS,
  MAX_TOTAL_BYTES,
  MEMORY_FILES,
  MemoryError,
  MemoryStore,
  SHORT_TERM_FILE,
  SHORT_TERM_LIMITS,
} from "./store.ts";
import type { AlertSender } from "../alerts.ts";
import type { DbError, DreamMessage, DreamRun, DreamState } from "../storage/gateway-db.ts";
import type { MemoryFiles, MemoryStoreLock } from "./store.ts";

export const MAX_DREAM_INPUT_CHARS = 120_000;
const MESSAGE_FETCH_LIMIT = 2000;
const OVERDUE_AFTER_MS = 36 * 3_600_000;
const OVERDUE_ALERT_COOLDOWN_MS = 24 * 3_600_000;
const WATCHDOG_INTERVAL = "6 hours";
const MAX_DIFF_STAT_CHARS = 600;
const SHA_LENGTH = 12;
const TRUNCATED_MARKER = "[truncated]";
const NOOP_SUMMARY = "Nothing new to consolidate.";
const INTERRUPTED = "interrupted";
const FENCED_JSON = /^```(?:json)?[ \t]*\r?\n(?<body>[^]*?)\r?\n```$/u;

const DREAM_SYSTEM_PROMPT = getPrompt("dream/system");
const DREAM_INSTRUCTIONS = renderPrompt("dream/instructions", {
  longTermMaxLines: String(LONG_TERM_LIMITS.maxLines),
  longTermMaxBytes: String(LONG_TERM_LIMITS.maxBytes),
  shortTermMaxLines: String(SHORT_TERM_LIMITS.maxLines),
  shortTermMaxBytes: String(SHORT_TERM_LIMITS.maxBytes),
  maxTotalBytes: String(MAX_TOTAL_BYTES),
});

const NonBlankString = Schema.String.check(Schema.isPattern(/\S/u));

export const DreamOutput = Schema.Struct({
  memoryMd: NonBlankString,
  projectsMd: NonBlankString,
  environmentMd: NonBlankString,
  shortTermMd: NonBlankString,
  changelog: NonBlankString,
  summary: NonBlankString,
});

export type DreamOutput = typeof DreamOutput.Type;

const decodeDreamOutput = Schema.decodeUnknownEffect(Schema.fromJsonString(DreamOutput), {
  onExcessProperty: "error",
});

export const DreamFailureReason = Schema.Literals([
  "invalid_dream_model",
  "model_failed",
  "invalid_output",
  "over_budget",
  "memory_changed_during_run",
  "memory_failed",
  "database_failed",
]);

export type DreamFailureReason = typeof DreamFailureReason.Type;

export class DreamError extends Schema.TaggedError<DreamError>()("DreamError", {
  reason: DreamFailureReason,
  message: Schema.String,
  runId: Schema.NullOr(Schema.Int),
}) {}

export class DreamAlreadyRunningError extends Schema.TaggedError<DreamAlreadyRunningError>()(
  "DreamAlreadyRunningError",
  { message: Schema.String },
) {}

export class InvalidDreamSchedule extends Schema.TaggedError<InvalidDreamSchedule>()(
  "InvalidDreamSchedule",
  { message: Schema.String },
) {}

export interface DreamResult {
  readonly runId: number;
  readonly status: "completed" | "noop";
  readonly gitCommitSha: string | null;
  readonly summary: string;
  readonly diffStat: string;
  readonly hasMore: boolean;
}

export interface DreamRunInfo {
  readonly id: number;
  readonly status: DreamRun["status"];
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly gitCommitSha: string | null;
  readonly summary: string | null;
}

export interface DreamStatus {
  readonly enabled: boolean;
  readonly schedule: string;
  readonly nextRunAt: string | null;
  readonly isRunning: boolean;
  readonly lastRun: DreamRunInfo | null;
}

export interface DreamSchedulePatch {
  readonly schedule?: string | null | undefined;
  readonly enabled?: boolean | undefined;
}

interface BatchRow {
  readonly message: DreamMessage;
  readonly text: string;
}

interface Batch {
  readonly rows: ReadonlyArray<BatchRow>;
  readonly startRowid: number;
  readonly endRowid: number;
  readonly hasMore: boolean;
}

const clip = (text: string, maxLength: number) => {
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, Math.max(maxLength - 1, 0))}…`;
};

const formatTimestamp = (at: DateTime.Utc) => DateTime.formatIso(at).slice(0, 16).replace("T", " ");

const renderMessage = (message: DreamMessage) =>
  `[${formatTimestamp(message.createdAt)}] <#${message.discordChannelId}> ${message.role}: ${message.contentText}`;

export const selectBatch = (
  messages: ReadonlyArray<DreamMessage>,
  lastProcessedRowid: number,
  isComplete: boolean,
): Batch => {
  const rows: Array<BatchRow> = [];
  let used = 0;
  for (const message of messages) {
    const text = renderMessage(message);
    const size = text.length + 1;
    if (rows.length === 0 && size > MAX_DREAM_INPUT_CHARS) {
      const keep = MAX_DREAM_INPUT_CHARS - TRUNCATED_MARKER.length - 2;
      rows.push({ message, text: `${text.slice(0, keep)}\n${TRUNCATED_MARKER}` });
      break;
    }
    if (used + size > MAX_DREAM_INPUT_CHARS) {
      break;
    }
    rows.push({ message, text });
    used += size;
  }
  const first = rows[0]?.message.rowid;
  const last = rows.at(-1)?.message.rowid;
  return {
    rows,
    startRowid: first ?? lastProcessedRowid,
    endRowid: last ?? lastProcessedRowid,
    hasMore: rows.length < messages.length || !isComplete,
  };
};

const isHeadingOnly = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .every((line) => line === "" || line.startsWith("#"));

const hasRunTrailer = (message: string, runId: number) =>
  message.split("\n").some((line) => line.trim() === `Dream-Run-Id: ${runId}`);

const asFileText = (text: string) => `${text.trim()}\n`;

const toMemoryFiles = (output: DreamOutput): MemoryFiles => ({
  "MEMORY.md": asFileText(output.memoryMd),
  "projects.md": asFileText(output.projectsMd),
  "environment.md": asFileText(output.environmentMd),
  "short-term.md": asFileText(output.shortTermMd),
});

const unwrapJson = (text: string) => {
  const trimmed = text.trim();
  return FENCED_JSON.exec(trimmed)?.groups?.["body"] ?? trimmed;
};

const shortSha = (sha: string | null) => (sha === null ? "none" : sha.slice(0, SHA_LENGTH));

const diffStatBlock = (diffStat: string, maxLength: number) =>
  diffStat.trim() === "" ? "" : `\n\`\`\`\n${clip(diffStat.trim(), maxLength)}\n\`\`\``;

const moreNotice = (hasMore: boolean) =>
  hasMore ? "\n_More messages are waiting. Run /dream again to continue._" : "";

export const formatDreamReply = (result: DreamResult, maxLength = MAX_MESSAGE_LENGTH) => {
  if (result.status === "noop") {
    return `🌙 Dream run #${result.runId}: ${NOOP_SUMMARY}`;
  }
  const header = `🌙 **Dream run #${result.runId} complete**\n\n`;
  const footer = `\n\n**Commit:** \`${shortSha(result.gitCommitSha)}\`${diffStatBlock(result.diffStat, MAX_DIFF_STAT_CHARS)}${moreNotice(result.hasMore)}`;
  const budget = maxLength - header.length - footer.length;
  return `${header}${clip(result.summary, budget)}${footer}`;
};

export const formatDreamFailure = (error: DreamError) =>
  error.runId === null
    ? `⚠️ Nightly dream run failed (${error.reason}). Check server logs.`
    : `⚠️ Nightly dream run #${error.runId} failed (${error.reason}). Check server logs.`;

const formatDreamLog = (result: DreamResult, changelog: string) =>
  `🌙 **Dream run #${result.runId}**\n\n${result.summary}\n\n${changelog.trim()}\n\n**Commit:** \`${shortSha(result.gitCommitSha)}\`${diffStatBlock(result.diffStat, MAX_DIFF_STAT_CHARS)}${moreNotice(result.hasMore)}`;

const toRunInfo = (run: DreamRun): DreamRunInfo => ({
  id: run.id,
  status: run.status,
  startedAt: DateTime.formatIso(run.startedAt),
  finishedAt: run.finishedAt === null ? null : DateTime.formatIso(run.finishedAt),
  gitCommitSha: run.gitCommitSha,
  summary: run.summary,
});

const nextRun = (cron: Cron.Cron, now: DateTime.Utc) => {
  try {
    return Option.some(DateTime.formatIso(DateTime.fromDateUnsafe(Cron.next(cron, now))));
  } catch {
    return Option.none<string>();
  }
};

const toDreamError =
  (runId: number | null) =>
  (error: DreamError | MemoryError | DbError): DreamError =>
    Match.valueTags(error, {
      DreamError: Function.identity,
      MemoryError: ({ reason, message }) =>
        new DreamError({
          reason: reason === "over_budget" ? "over_budget" : "memory_failed",
          message,
          runId,
        }),
      DbError: ({ message }) => new DreamError({ reason: "database_failed", message, runId }),
    });

const ioFailed = (operation: string) =>
  Effect.mapError(
    (cause: Error) =>
      new MemoryError({
        reason: "io_failed",
        message: `Dream ${operation} failed: ${cause.message}`,
        cause,
      }),
  );

const buildPrompt = (files: MemoryFiles, conversations: string) => {
  const memory = MEMORY_FILES.map(
    (file) => `<file name="${file}">\n${files[file].trimEnd()}\n</file>`,
  ).join("\n");
  const history = conversations === "" ? "(no new conversations)" : conversations;
  return `<memory_files>\n${memory}\n</memory_files>\n\n<conversations>\n${history}\n</conversations>\n\n${DREAM_INSTRUCTIONS}`;
};

const makeDreamService = Effect.gen(function* () {
  const config = yield* AppConfig;
  const db = yield* GatewayDb;
  const store = yield* MemoryStore;
  const backends = yield* BackendRouter;
  const pi = yield* PiDurableService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;

  const runLock = yield* Semaphore.make(1);
  const scheduleLock = yield* Semaphore.make(1);
  const watchdogLock = yield* Semaphore.make(1);
  const isRunning = yield* Ref.make(false);
  const sender = yield* Ref.make(Option.none<AlertSender>());
  const senderReady = yield* Latch.make();
  const cronHandle = yield* FiberHandle.make<void, never>();

  const post = Effect.fnUntraced(function* (channelId: string | undefined, content: string) {
    const send = yield* Ref.get(sender);
    if (channelId === undefined || Option.isNone(send)) {
      yield* Effect.logInfo(content);
      return true;
    }
    return yield* send.value(channelId, { content }).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Could not post a dream notice", errorForLog(error)).pipe(
          Effect.as(false),
        ),
      ),
    );
  });

  const postAlert = (content: string) => post(config.discord.alertsChannelId, content);

  const postReport = Effect.fnUntraced(
    function* (text: string) {
      const channelId = config.discord.dreamLogChannelId;
      const send = yield* Ref.get(sender);
      if (channelId === undefined || Option.isNone(send)) {
        yield* Effect.logInfo("Dream report", { report: text });
        return;
      }
      for (const part of formatReply(text)) {
        yield* send.value(channelId, { content: part.content, files: part.files });
      }
    },
    Effect.catch((error) =>
      Effect.logWarning("Could not post the dream report", errorForLog(error)),
    ),
  );

  const dreamLogDir = path.join(store.root, "dream-log");

  const removeIndexLock = fs
    .remove(path.join(store.root, ".git", "index.lock"), { force: true })
    .pipe(ioFailed("lock cleanup"));

  const removeTempFiles = Effect.gen(function* () {
    yield* fs.makeDirectory(dreamLogDir, { recursive: true });
    for (const dir of [store.root, dreamLogDir]) {
      const names = yield* fs.readDirectory(dir);
      for (const name of names.filter((entry) => entry.endsWith(".tmp"))) {
        yield* fs.remove(path.join(dir, name), { force: true });
      }
    }
  }).pipe(ioFailed("cleanup"));

  const restoreBase = (locked: MemoryStoreLock, baseSha: string | null) =>
    Effect.gen(function* () {
      if (baseSha !== null) {
        yield* locked.git("reset", "-q", "--hard", baseSha);
      }
      yield* locked.git("clean", "-q", "-fd");
      yield* removeTempFiles;
      yield* locked.refresh;
    });

  const writeDreamLog = Effect.fnUntraced(function* (
    runId: number,
    changelog: string,
    now: DateTime.Utc,
  ) {
    const date = DateTime.formatIsoDateUtc(now);
    const time = DateTime.formatIso(now).slice(11, 19);
    const file = path.join(dreamLogDir, `${date}.md`);
    const temp = `${file}.tmp`;
    yield* fs.makeDirectory(dreamLogDir, { recursive: true });
    const existing = yield* fs
      .readFileString(file)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
    const section = `## ${time} UTC (run #${runId})\n\n${changelog.trim()}\n`;
    const content =
      existing.trim() === ""
        ? `# Dream Log ${date}\n\n${section}`
        : `${existing.trimEnd()}\n\n${section}`;
    yield* fs.writeFileString(temp, content);
    yield* fs.rename(temp, file);
  }, ioFailed("log write"));

  const recoverApplying = Effect.fnUntraced(function* (run: DreamRun) {
    const committedSha = yield* store.withLock((locked) =>
      Effect.gen(function* () {
        yield* removeIndexLock;
        const message = yield* locked.git("log", "-1", "--format=%B");
        if (hasRunTrailer(message, run.id)) {
          yield* removeTempFiles;
          yield* locked.refresh;
          return Option.some(yield* locked.git("rev-parse", "HEAD"));
        }
        yield* restoreBase(locked, run.baseSha);
        return Option.none<string>();
      }),
    );
    if (Option.isSome(committedSha)) {
      yield* db.completeDreamRunAndAdvanceCursor(run.id, {
        gitCommitSha: committedSha.value,
        batchEndRowid: run.batchEndRowid,
        summary: run.summary,
      });
      yield* Effect.logInfo("Finished recording a dream run that committed before a crash", {
        runId: run.id,
      });
      return;
    }
    yield* db.failDreamRun(run.id, INTERRUPTED);
    yield* Effect.logWarning("Rolled back a dream run interrupted while applying", {
      runId: run.id,
    });
  });

  const reconcile = Effect.gen(function* () {
    const active = yield* db.listActiveDreamRuns();
    if (active.length === 0) {
      return;
    }
    const latestId = yield* db.getLatestDreamRunId();
    for (const run of active) {
      const isLatest = Option.contains(latestId, run.id);
      if (isLatest && run.status === "applying") {
        yield* recoverApplying(run);
        continue;
      }
      yield* db.failDreamRun(run.id, INTERRUPTED);
      yield* Effect.logWarning("Marked an interrupted dream run as failed", { runId: run.id });
    }
  });

  const renderConversations = Effect.fnUntraced(function* (rows: ReadonlyArray<BatchRow>) {
    const groups = new Map<string, Array<string>>();
    for (const { message, text } of rows) {
      const lines = groups.get(message.sessionId) ?? [];
      lines.push(text);
      groups.set(message.sessionId, lines);
    }
    const sections = yield* Effect.forEach(groups, ([sessionId, lines]) =>
      pi.getSession(sessionId).pipe(
        Effect.catch(() => Effect.succeed(Option.none())),
        Effect.map((info) => {
          const lineage = Option.match(info, {
            onNone: () => "",
            onSome: ({ parentSessionId, forkEntryId }) =>
              parentSessionId === null
                ? ""
                : ` parent="${parentSessionId}" fork_entry="${forkEntryId ?? ""}"`,
          });
          return `<session id="${sessionId}"${lineage}>\n${lines.join("\n")}\n</session>`;
        }),
      ),
    );
    return sections.join("\n\n");
  });

  const resolveDreamModel = (runId: number) =>
    backends.resolveModel({ jobModelOverride: config.models.dream }).pipe(
      Effect.catch(
        () =>
          new DreamError({
            reason: "invalid_dream_model",
            message: `Dream model "${config.models.dream}" is not available`,
            runId,
          }),
      ),
      Effect.flatMap((model) =>
        isCliModel(model)
          ? new DreamError({
              reason: "invalid_dream_model",
              message: `Dream model "${config.models.dream}" must be a native model, not a CLI model`,
              runId,
            })
          : Effect.succeed(model),
      ),
    );

  const infer = Effect.fnUntraced(function* (runId: number, prompt: string) {
    const model = yield* resolveDreamModel(runId);
    const text = yield* Effect.tryPromise((signal) =>
      completeText(
        backends.getModels(),
        model,
        { systemPrompt: DREAM_SYSTEM_PROMPT, prompt },
        signal,
      ),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new DreamError({
            reason: "model_failed",
            message: `Dream model call failed: ${cause.message}`,
            runId,
          }),
      ),
    );
    if (text === "") {
      return yield* new DreamError({
        reason: "model_failed",
        message: "Dream model returned no usable answer",
        runId,
      });
    }
    const output = yield* decodeDreamOutput(unwrapJson(text)).pipe(
      Effect.mapError(
        (cause) =>
          new DreamError({
            reason: "invalid_output",
            message: `Dream model returned invalid output: ${cause.message}`,
            runId,
          }),
      ),
    );
    const files = toMemoryFiles(output);
    const violation = budgetViolation(files);
    if (Option.isSome(violation)) {
      return yield* new DreamError({ reason: "over_budget", message: violation.value, runId });
    }
    return { output, files };
  });

  const applyAndFinalize = Effect.fnUntraced(function* (
    run: DreamRun,
    batch: Batch,
    baseSha: string,
    { output, files }: { readonly output: DreamOutput; readonly files: MemoryFiles },
    leaveActive: Effect.Effect<void>,
  ) {
    const now = yield* DateTime.now;
    const date = DateTime.formatIsoDateUtc(now);
    return yield* store.withLock((locked) =>
      Effect.gen(function* () {
        const head = yield* locked.git("rev-parse", "HEAD");
        const status = yield* locked.git("status", "--porcelain");
        if (head !== baseSha || status !== "") {
          return yield* new DreamError({
            reason: "memory_changed_during_run",
            message: "Memory changed while the dream model was running",
            runId: run.id,
          });
        }
        yield* db.markDreamRunApplying(run.id);
        const rollback = Effect.gen(function* () {
          const message = yield* locked
            .git("log", "-1", "--format=%B")
            .pipe(Effect.catch(() => Effect.succeed("")));
          if (hasRunTrailer(message, run.id)) {
            yield* leaveActive;
            return;
          }
          yield* restoreBase(locked, baseSha);
        }).pipe(
          Effect.catch((error) =>
            Effect.logError("Could not roll back a failed dream run", errorForLog(error)).pipe(
              Effect.andThen(leaveActive),
            ),
          ),
        );
        const commitSha = yield* Effect.gen(function* () {
          yield* locked.writeFiles(files);
          yield* writeDreamLog(run.id, output.changelog, now);
          const committed = yield* locked.commitAll(
            `chore(memory): dream ${date}\n\nDream-Run-Id: ${run.id}`,
          );
          return Option.getOrElse(committed, () => baseSha);
        }).pipe(Effect.tapError(() => rollback));
        const diffStat = yield* locked
          .git("diff", "--stat", `${baseSha}..${commitSha}`)
          .pipe(Effect.catch(() => Effect.succeed("")));
        yield* locked.refresh.pipe(Effect.ignore);
        yield* db
          .completeDreamRunAndAdvanceCursor(run.id, {
            gitCommitSha: commitSha,
            batchEndRowid: batch.endRowid,
            summary: output.summary,
          })
          .pipe(Effect.tapError(() => leaveActive));
        return { commitSha, diffStat };
      }),
    );
  }, Effect.uninterruptible);

  const consolidate = Effect.fnUntraced(function* (
    run: DreamRun,
    batch: Batch,
    baseSha: string,
    memory: MemoryFiles,
  ) {
    let isLeftActive = false;
    const leaveActive = Effect.sync(() => {
      isLeftActive = true;
    });
    return yield* Effect.gen(function* () {
      const conversations = yield* renderConversations(batch.rows);
      const inferred = yield* infer(run.id, buildPrompt(memory, conversations));
      const { commitSha, diffStat } = yield* applyAndFinalize(
        run,
        batch,
        baseSha,
        inferred,
        leaveActive,
      );
      const result: DreamResult = {
        runId: run.id,
        status: "completed",
        gitCommitSha: commitSha,
        summary: inferred.output.summary,
        diffStat,
        hasMore: batch.hasMore,
      };
      yield* postReport(formatDreamLog(result, inferred.output.changelog));
      return result;
    }).pipe(
      Effect.mapError(toDreamError(run.id)),
      Effect.tapError((error) =>
        Effect.gen(function* () {
          yield* Effect.logError("Dream run failed", {
            runId: run.id,
            reason: error.reason,
            message: error.message,
          });
          if (isLeftActive) {
            return;
          }
          yield* db
            .failDreamRun(run.id, error.reason)
            .pipe(
              Effect.catch((error_) =>
                Effect.logError("Could not record a failed dream run", errorForLog(error_)),
              ),
            );
        }),
      ),
    );
  });

  const prepare = Effect.fnUntraced(function* (batch: Batch) {
    const date = DateTime.formatIsoDateUtc(yield* DateTime.now);
    return yield* store.withLock((locked) =>
      Effect.gen(function* () {
        const status = yield* locked.git("status", "--porcelain");
        const current = yield* locked.refresh;
        const isNoop =
          batch.rows.length === 0 && status === "" && isHeadingOnly(current.files[SHORT_TERM_FILE]);
        if (!isNoop) {
          yield* locked.commitAll(`chore(memory): pre-dream snapshot ${date}`);
        }
        const baseSha = yield* locked.git("rev-parse", "HEAD");
        return { isNoop, baseSha, memory: current.files };
      }),
    );
  });

  const recordNoop = (run: DreamRun, batch: Batch) =>
    db
      .completeDreamRunAndAdvanceCursor(run.id, {
        gitCommitSha: null,
        batchEndRowid: batch.endRowid,
        summary: NOOP_SUMMARY,
      })
      .pipe(
        Effect.mapError(toDreamError(run.id)),
        Effect.tapError((error) =>
          db
            .failDreamRun(run.id, error.reason)
            .pipe(
              Effect.catch((error_) =>
                Effect.logError("Could not record a failed dream run", errorForLog(error_)),
              ),
            ),
        ),
      );

  const execute = Effect.gen(function* () {
    yield* reconcile;
    const state = yield* db.getDreamState();
    const fetched = yield* db.listMessagesAfterRowid(
      state.lastProcessedRowid,
      MESSAGE_FETCH_LIMIT + 1,
    );
    const batch = selectBatch(
      fetched.slice(0, MESSAGE_FETCH_LIMIT),
      state.lastProcessedRowid,
      fetched.length <= MESSAGE_FETCH_LIMIT,
    );
    const { isNoop, baseSha, memory } = yield* prepare(batch);
    const run = yield* db.startDreamRun({
      baseSha,
      batchStartRowid: batch.startRowid,
      batchEndRowid: batch.endRowid,
    });
    if (!isNoop) {
      return yield* consolidate(run, batch, baseSha, memory);
    }
    yield* recordNoop(run, batch);
    return {
      runId: run.id,
      status: "noop",
      gitCommitSha: null,
      summary: NOOP_SUMMARY,
      diffStat: "",
      hasMore: false,
    } satisfies DreamResult;
  }).pipe(
    Effect.mapError(toDreamError(null)),
    Effect.tapError((error) => postAlert(formatDreamFailure(error))),
  );

  const runExclusive = Semaphore.withPermitsIfAvailable(
    runLock,
    1,
  )(
    Ref.set(isRunning, true).pipe(
      Effect.andThen(execute),
      Effect.ensuring(Ref.set(isRunning, false)),
    ),
  );

  const runNow = Effect.fn("DreamService.runNow")(function* () {
    const fiber = yield* Effect.forkIn(runExclusive, scope);
    const result = yield* Fiber.join(fiber);
    if (Option.isNone(result)) {
      return yield* new DreamAlreadyRunningError({
        message: "A dream run is already in progress.",
      });
    }
    return result.value;
  });

  const runScheduled = runNow().pipe(
    Effect.catchTag("DreamAlreadyRunningError", () =>
      Effect.logInfo("Skipped a scheduled dream run because one is already running"),
    ),
    Effect.catchTag("DreamError", () => Effect.void),
    Effect.forkIn(scope),
    Effect.asVoid,
  );

  const effectiveSchedule = (state: DreamState) => {
    const schedule = state.scheduleExpr ?? config.dream.schedule ?? DEFAULT_DREAM_SCHEDULE;
    const isEnabled = state.scheduleEnabled ?? config.dream.schedule !== null;
    return { schedule, isEnabled, cron: parseDreamSchedule(schedule) };
  };

  const applySchedule = Effect.fnUntraced(function* (state: DreamState) {
    const { schedule, isEnabled, cron } = effectiveSchedule(state);
    if (!isEnabled || Result.isFailure(cron)) {
      if (isEnabled && Result.isFailure(cron)) {
        yield* Effect.logError("Dream schedule is unusable, so it is stopped", {
          schedule,
          reason: cron.failure,
        });
      }
      yield* FiberHandle.clear(cronHandle);
      return;
    }
    const loop = Stream.fromSchedule(Schedule.cron(cron.success)).pipe(
      Stream.runForEach(() => runScheduled),
      Effect.catchCause((cause) =>
        Effect.logError("Dream schedule stopped", errorForLog(Cause.squash(cause))),
      ),
    );
    yield* FiberHandle.run(cronHandle)(loop);
  });

  const describe = Effect.fnUntraced(function* (state: DreamState) {
    const { schedule, isEnabled, cron } = effectiveSchedule(state);
    const now = yield* DateTime.now;
    const next = Result.isSuccess(cron) ? nextRun(cron.success, now) : Option.none();
    const enabled = isEnabled && Option.isSome(next);
    const lastRun = yield* db.getLastCompletedDreamRun();
    return {
      enabled,
      schedule,
      nextRunAt: enabled ? Option.getOrNull(next) : null,
      isRunning: yield* Ref.get(isRunning),
      lastRun: Option.match(lastRun, { onNone: () => null, onSome: toRunInfo }),
    } satisfies DreamStatus;
  });

  const status = Effect.fn("DreamService.status")(function* () {
    return yield* describe(yield* db.getDreamState());
  });

  const updateSchedule = Effect.fn("DreamService.updateSchedule")(function* (
    patch: DreamSchedulePatch,
  ) {
    const requested = patch.schedule;
    if (requested !== undefined && requested !== null) {
      const parsed = parseDreamSchedule(requested, yield* DateTime.now);
      if (Result.isFailure(parsed)) {
        return yield* new InvalidDreamSchedule({
          message: `Invalid cron expression "${requested}": ${parsed.failure}`,
        });
      }
    }
    const next = yield* Effect.uninterruptible(
      scheduleLock.withPermit(
        Effect.gen(function* () {
          const state = yield* db.getDreamState();
          const updated = yield* db.updateDreamSchedule({
            scheduleExpr: requested === undefined ? state.scheduleExpr : requested,
            scheduleEnabled: patch.enabled ?? state.scheduleEnabled,
          });
          yield* applySchedule(updated);
          return updated;
        }),
      ),
    );
    return yield* describe(next);
  });

  const checkOverdue = watchdogLock
    .withPermit(
      Effect.gen(function* () {
        const state = yield* db.getDreamState();
        const active = effectiveSchedule(state);
        if (!active.isEnabled || active.cron === null || Result.isFailure(active.cron)) {
          return;
        }
        const lastRun = yield* db.getLastCompletedDreamRun();
        const since = Option.match(lastRun, {
          onNone: () => state.enabledAt,
          onSome: (run) => run.finishedAt ?? run.startedAt,
        });
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const age = nowMs - DateTime.toEpochMillis(since);
        if (age <= OVERDUE_AFTER_MS) {
          return;
        }
        const lastAlert = state.lastOverdueAlertAt;
        if (
          lastAlert !== null &&
          nowMs - DateTime.toEpochMillis(lastAlert) <= OVERDUE_ALERT_COOLDOWN_MS
        ) {
          return;
        }
        const isDelivered = yield* postAlert(
          `⏰ Nightly dream is overdue: no successful run in ${formatDuration(age)}. Check server logs.`,
        );
        if (isDelivered) {
          yield* db.setDreamOverdueAlertAt(now);
        }
      }),
    )
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not check for an overdue dream", errorForLog(error)),
      ),
    );

  const attachSender = Effect.fn("DreamService.attachSender")(function* (send: AlertSender) {
    yield* Ref.set(sender, Option.some(send));
    yield* senderReady.open;
  });

  yield* store.withLock(() => removeIndexLock);
  yield* reconcile;
  yield* applySchedule(yield* db.getDreamState());
  if (config.discord.botToken === undefined) {
    yield* senderReady.open;
  }
  yield* senderReady.await.pipe(
    Effect.andThen(checkOverdue.pipe(Effect.repeat(Schedule.spaced(WATCHDOG_INTERVAL)))),
    Effect.forkScoped,
  );

  return { runNow, status, updateSchedule, attachSender, checkOverdue };
});

export class DreamService extends Context.Service<
  DreamService,
  {
    readonly runNow: () => Effect.Effect<DreamResult, DreamError | DreamAlreadyRunningError>;
    readonly status: () => Effect.Effect<DreamStatus, DbError>;
    readonly updateSchedule: (
      patch: DreamSchedulePatch,
    ) => Effect.Effect<DreamStatus, InvalidDreamSchedule | DbError>;
    readonly attachSender: (send: AlertSender) => Effect.Effect<void>;
    readonly checkOverdue: Effect.Effect<void>;
  }
>()("@beansie/server/memory/DreamService") {
  static readonly layer = Layer.effect(DreamService, makeDreamService);
}
