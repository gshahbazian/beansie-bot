import { ChannelType } from "discord.js";
import {
  Cause,
  Context,
  Cron,
  DateTime,
  Effect,
  Exit,
  FiberSet,
  Latch,
  Layer,
  Option,
  Ref,
  Result,
  Schedule,
  Schema,
  Semaphore,
} from "effect";

import { postAlert } from "../alerts.ts";
import { AppConfig, parseDreamSchedule } from "../config.ts";
import { MAX_MESSAGE_LENGTH, MAX_THREAD_NAME_LENGTH } from "../discord/format.ts";
import { errorForLog } from "../logging.ts";
import { BackendRouter } from "../runtime/models.ts";
import { GatewayDb, ManualClaim, ScheduledClaim } from "../storage/gateway-db.ts";
import type { AlertSender } from "../alerts.ts";
import type { DiscordChannel, DiscordError } from "../discord/transport.ts";
import type { RunOutcome } from "../discord/router.ts";
import type {
  DbError,
  NewScheduledJob,
  ScheduledJob,
  ScheduleKind,
  ThreadMode,
} from "../storage/gateway-db.ts";

const POLL_INTERVAL = "15 seconds";
const CRON_FIELDS = 5;
const MAX_ERROR_LENGTH = 500;
const ISO_TIMESTAMP =
  /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})T(?<hour>\d{2}):(?<minute>\d{2})(?::(?<second>\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](?<offsetHour>\d{2}):(?<offsetMinute>\d{2}))$/u;
const CANONICAL_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const MAX_OFFSET_HOURS = 14;
const MINUTES_PER_HOUR = 60;
const LOCAL_TIME_FORMAT = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

export const PRIVATE_THREAD_SCHEDULES =
  "Schedules cannot be managed from private threads: their prompts would post outside the thread.";
const NOT_A_TEXT_CHANNEL = "Schedules can only belong to text channels and their public threads.";
const NOT_READY = "Discord is not connected yet, so schedules cannot run or be checked right now.";

export class ScheduleError extends Schema.TaggedError<ScheduleError>()("ScheduleError", {
  reason: Schema.Literals(["invalid", "not_found", "already_running", "not_ready"]),
  message: Schema.String,
}) {}

const invalid = (message: string) => new ScheduleError({ reason: "invalid", message });

const notFound = (id: number) =>
  new ScheduleError({ reason: "not_found", message: `No schedule #${id} here.` });

export interface NewSchedule {
  readonly discordChannelId: string;
  readonly name: string;
  readonly prompt: string;
  readonly scheduleKind: ScheduleKind;
  readonly cronExpr?: string | undefined;
  readonly runAt?: string | undefined;
  readonly threadMode?: ThreadMode | undefined;
  readonly modelOverride?: string | undefined;
}

export type ScheduleChangeSource = "schedule_job" | "/schedule" | "HTTP";

type ScheduleChange = "created" | "paused" | "resumed" | "deleted";

const CHANGE_ICONS: Record<ScheduleChange, string> = {
  created: "🗓️",
  paused: "⏸️",
  resumed: "▶️",
  deleted: "🗑️",
};

export interface SchedulerExecutor {
  readonly fetchChannel: (channelId: string) => Effect.Effect<DiscordChannel, DiscordError>;
  readonly sendMessage: AlertSender;
  readonly execute: (
    job: ScheduledJob,
    onTriggerSent: (messageId: string) => Effect.Effect<void, DbError>,
  ) => Effect.Effect<RunOutcome, Error>;
}

const formatIso = (value: DateTime.Utc | null) =>
  value === null ? null : DateTime.formatIso(value);

export const toJobView = (job: ScheduledJob) => ({
  id: job.id,
  channelId: job.discordChannelId,
  name: job.name,
  prompt: job.prompt,
  scheduleKind: job.scheduleKind,
  cronExpr: job.cronExpr,
  runAt: formatIso(job.runAt),
  threadMode: job.threadMode,
  modelOverride: job.modelOverride,
  enabled: job.enabled,
  nextRunAt: formatIso(job.nextRunAt),
  lastRunAt: formatIso(job.lastRunAt),
  lastStatus: job.lastStatus,
  lastError: job.lastError,
  activeMessageId: job.activeMessageId,
  createdAt: DateTime.formatIso(job.createdAt),
  updatedAt: DateTime.formatIso(job.updatedAt),
});

export type ScheduledJobView = ReturnType<typeof toJobView>;

export const parseScheduleCron = (expression: string, now?: DateTime.DateTime) => {
  const trimmed = expression.trim();
  if (trimmed.split(/\s+/u).length !== CRON_FIELDS) {
    return Result.fail(
      "cron expressions need exactly 5 fields: minute, hour, day of month, month, day of week",
    );
  }
  return parseDreamSchedule(trimmed, now);
};

export const nextCronRun = (expression: string, now: DateTime.Utc) => {
  const parsed = parseScheduleCron(expression, now);
  if (Result.isFailure(parsed)) {
    return Option.none<DateTime.Utc>();
  }
  try {
    return Option.some(DateTime.fromDateUnsafe(Cron.next(parsed.success, now)));
  } catch {
    return Option.none<DateTime.Utc>();
  }
};

const isRealCalendarTime = (groups: Partial<Record<string, string>>) => {
  const part = (name: string) => Number(groups[name] ?? "0");
  const date = new Date(0);
  date.setUTCFullYear(part("year"), part("month") - 1, part("day"));
  date.setUTCHours(part("hour"), part("minute"), part("second"));
  return (
    date.getUTCFullYear() === part("year") &&
    date.getUTCMonth() === part("month") - 1 &&
    date.getUTCDate() === part("day") &&
    date.getUTCHours() === part("hour") &&
    date.getUTCMinutes() === part("minute") &&
    date.getUTCSeconds() === part("second") &&
    part("offsetHour") <= MAX_OFFSET_HOURS &&
    part("offsetMinute") < MINUTES_PER_HOUR
  );
};

export const parseRunAt = (input: string) => {
  const trimmed = input.trim();
  const groups = ISO_TIMESTAMP.exec(trimmed)?.groups;
  if (groups === undefined || !isRealCalendarTime(groups)) {
    return Option.none<DateTime.Utc>();
  }
  return Option.filter(Option.map(DateTime.make(trimmed), DateTime.toUtc), (at) =>
    CANONICAL_UTC.test(DateTime.formatIso(at)),
  );
};

export const owningChannelId = (channel: DiscordChannel): Result.Result<string, string> => {
  if (channel.type === ChannelType.GuildText) {
    return Result.succeed(channel.id);
  }
  if (channel.type === ChannelType.PrivateThread) {
    return Result.fail(PRIVATE_THREAD_SCHEDULES);
  }
  if (channel.parent === null || !channel.parent.isText) {
    return Result.fail(NOT_A_TEXT_CHANNEL);
  }
  return Result.succeed(channel.parent.id);
};

const describeTiming = (job: ScheduledJob) => {
  if (job.scheduleKind === "cron") {
    return `cron \`${job.cronExpr ?? ""}\``;
  }
  if (job.runAt === null) {
    return "once";
  }
  return `once at ${LOCAL_TIME_FORMAT.format(DateTime.toDate(job.runAt))}`;
};

const scheduleChangeNotice = (
  change: ScheduleChange,
  job: ScheduledJob,
  source: ScheduleChangeSource,
) =>
  `${CHANGE_ICONS[change]} Schedule #${job.id} "${job.name}" ${change} via ${source} · <#${job.discordChannelId}> · ${describeTiming(job)}`;

const nextRunAfter = (job: ScheduledJob, now: DateTime.Utc) => {
  if (job.scheduleKind === "once" || job.cronExpr === null) {
    return null;
  }
  return Option.getOrNull(nextCronRun(job.cronExpr, now));
};

const describeError = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, MAX_ERROR_LENGTH);
};

const fromDiscord = (channelId: string) => (error: DiscordError) => {
  if (error.reason === "unavailable") {
    return invalid(`Channel ${channelId} is not available.`);
  }
  return new ScheduleError({ reason: "not_ready", message: NOT_READY });
};

const makeScheduler = Effect.gen(function* () {
  const { discord } = yield* AppConfig;
  const db = yield* GatewayDb;
  const scope = yield* Effect.scope;
  const backends = yield* BackendRouter;
  const fibers = yield* FiberSet.make();
  const executorLock = yield* Semaphore.make(1);
  const executorRef = yield* Ref.make(Option.none<SchedulerExecutor>());
  const isReady = yield* Latch.make();
  const hasReconciled = yield* Ref.make(false);

  const requireExecutor = Effect.flatMap(Ref.get(executorRef), (executor) => {
    if (Option.isNone(executor)) {
      return Effect.fail(new ScheduleError({ reason: "not_ready", message: NOT_READY }));
    }
    return Effect.succeed(executor.value);
  });

  const fetchChannel = Effect.fn("SchedulerService.fetchChannel")(function* (channelId: string) {
    const executor = yield* requireExecutor;
    return yield* executor.fetchChannel(channelId).pipe(Effect.mapError(fromDiscord(channelId)));
  });

  const announce = Effect.fnUntraced(function* (
    change: ScheduleChange,
    job: ScheduledJob,
    source: ScheduleChangeSource,
  ) {
    const executor = yield* Ref.get(executorRef);
    const content = scheduleChangeNotice(change, job, source);
    if (Option.isNone(executor)) {
      return yield* Effect.logInfo(content);
    }
    yield* postAlert(discord.alertsChannelId, content, executor.value.sendMessage).pipe(
      Effect.forkIn(scope),
    );
  });

  const prepareTiming = Effect.fnUntraced(function* (input: NewSchedule, now: DateTime.Utc) {
    const cronExpr = input.cronExpr?.trim() ?? "";
    const runAt = input.runAt?.trim() ?? "";
    if (input.scheduleKind === "cron") {
      if (runAt !== "") {
        return yield* invalid("runAt only applies to once schedules.");
      }
      const parsed = parseScheduleCron(cronExpr, now);
      if (Result.isFailure(parsed)) {
        return yield* invalid(`Invalid cron expression "${cronExpr}": ${parsed.failure}`);
      }
      const next = nextCronRun(cronExpr, now);
      if (Option.isNone(next)) {
        return yield* invalid(`Cron expression "${cronExpr}" never runs.`);
      }
      return { cronExpr, runAt: null, nextRunAt: next.value };
    }
    if (cronExpr !== "") {
      return yield* invalid("cronExpr only applies to cron schedules.");
    }
    const parsed = parseRunAt(runAt);
    if (Option.isNone(parsed)) {
      return yield* invalid("runAt must be an ISO 8601 timestamp like 2026-12-24T09:00:00Z.");
    }
    if (!DateTime.isGreaterThan(parsed.value, now)) {
      return yield* invalid("runAt must be in the future.");
    }
    return { cronExpr: null, runAt: parsed.value, nextRunAt: parsed.value };
  });

  const prepareModel = Effect.fnUntraced(function* (input: NewSchedule, threadMode: ThreadMode) {
    const modelOverride = input.modelOverride?.trim() ?? "";
    if (modelOverride === "") {
      return null;
    }
    if (threadMode === "channel") {
      return yield* invalid(
        "modelOverride only works with threadMode new_thread: channel runs use the channel's model.",
      );
    }
    yield* backends
      .resolveModel({ sessionModelOverride: modelOverride })
      .pipe(Effect.mapError(({ message }) => invalid(message)));
    return modelOverride;
  });

  const prepareJob = Effect.fnUntraced(function* (input: NewSchedule, now: DateTime.Utc) {
    const name = input.name.trim();
    if (name === "" || name.length > MAX_THREAD_NAME_LENGTH) {
      return yield* invalid(`name must be 1-${MAX_THREAD_NAME_LENGTH} characters.`);
    }
    const prompt = input.prompt.trim();
    if (prompt === "" || prompt.length > MAX_MESSAGE_LENGTH) {
      return yield* invalid(`prompt must be 1-${MAX_MESSAGE_LENGTH} characters.`);
    }
    const threadMode = input.threadMode ?? "new_thread";
    const modelOverride = yield* prepareModel(input, threadMode);
    const timing = yield* prepareTiming(input, now);
    return {
      discordChannelId: input.discordChannelId,
      name,
      prompt,
      scheduleKind: input.scheduleKind,
      threadMode,
      modelOverride,
      ...timing,
    } satisfies NewScheduledJob;
  });

  const createJob = Effect.fn("SchedulerService.createJob")(function* (
    input: NewSchedule,
    source: ScheduleChangeSource,
  ) {
    const job = yield* prepareJob(input, yield* DateTime.now);
    const channel = yield* fetchChannel(input.discordChannelId);
    if (channel.type !== ChannelType.GuildText) {
      return yield* invalid("Schedules can only target text channels.");
    }
    const created = yield* db.createScheduledJob(job);
    yield* announce("created", created, source);
    return created;
  });

  const listJobs = Effect.fn("SchedulerService.listJobs")((channelId?: string) =>
    db.listScheduledJobs(channelId),
  );

  const requireJob = Effect.fnUntraced(function* (id: number, channelId?: string) {
    const job = yield* db.getScheduledJob(id, channelId);
    if (Option.isNone(job)) {
      return yield* notFound(id);
    }
    return job.value;
  });

  const resumeAt = Effect.fnUntraced(function* (job: ScheduledJob) {
    const now = yield* DateTime.now;
    if (job.scheduleKind === "cron") {
      const next = nextCronRun(job.cronExpr ?? "", now);
      if (Option.isNone(next)) {
        return yield* invalid(`Schedule #${job.id} has no upcoming run.`);
      }
      return next.value;
    }
    if (job.runAt === null || !DateTime.isGreaterThan(job.runAt, now)) {
      return yield* invalid(
        `Schedule #${job.id} was a one-time run whose time has passed. Delete it and add a new one.`,
      );
    }
    return job.runAt;
  });

  const pause = Effect.fnUntraced(function* (
    job: ScheduledJob,
    source: ScheduleChangeSource,
    channelId?: string,
  ) {
    const paused = yield* db.pauseScheduledJob(job.id, channelId);
    if (Option.isNone(paused)) {
      return yield* notFound(job.id);
    }
    if (job.enabled) {
      yield* announce("paused", paused.value, source);
    }
    return paused.value;
  });

  const setEnabled = Effect.fn("SchedulerService.setEnabled")(function* (
    id: number,
    enabled: boolean,
    source: ScheduleChangeSource,
    channelId?: string,
  ) {
    const job = yield* requireJob(id, channelId);
    if (!enabled) {
      return yield* pause(job, source, channelId);
    }
    if (job.enabled) {
      return job;
    }
    const resumed = yield* db.resumeScheduledJob(id, yield* resumeAt(job), channelId);
    if (Option.isSome(resumed)) {
      yield* announce("resumed", resumed.value, source);
      return resumed.value;
    }
    const current = yield* requireJob(id, channelId);
    if (current.enabled) {
      return current;
    }
    return yield* invalid(`Schedule #${id} cannot be resumed right now.`);
  });

  const deleteJob = Effect.fn("SchedulerService.deleteJob")(function* (
    id: number,
    source: ScheduleChangeSource,
    channelId?: string,
  ) {
    const job = yield* requireJob(id, channelId);
    if (!(yield* db.deleteScheduledJob(id, channelId))) {
      return yield* notFound(id);
    }
    yield* announce("deleted", job, source);
  });

  const settle = (
    job: ScheduledJob,
    activeMessageId: string | null,
    exit: Exit.Exit<RunOutcome, Error>,
  ) => {
    if (Exit.isSuccess(exit)) {
      const outcome = exit.value;
      if (outcome === "interrupted") {
        return Effect.logWarning("Scheduled run left for restart recovery", { outcome });
      }
      if (outcome === "completed") {
        return db.setScheduledJobStatus(job.id, activeMessageId, "completed", null);
      }
      return db.setScheduledJobStatus(job.id, activeMessageId, "failed", outcome);
    }
    if (Cause.hasInterruptsOnly(exit.cause)) {
      return Effect.void;
    }
    const error = Cause.squash(exit.cause);
    return Effect.logError("Scheduled run failed", errorForLog(error)).pipe(
      Effect.andThen(
        db.setScheduledJobStatus(job.id, activeMessageId, "failed", describeError(error)),
      ),
    );
  };

  const executeJob = (executor: SchedulerExecutor, job: ScheduledJob) =>
    Effect.gen(function* () {
      const activeMessageId = yield* Ref.make<string | null>(null);
      const onTriggerSent = (messageId: string) =>
        db
          .setScheduledJobActiveMessage(job.id, messageId)
          .pipe(Effect.andThen(Ref.set(activeMessageId, messageId)));
      yield* executor.execute(job, onTriggerSent).pipe(
        Effect.onExit((exit) =>
          Ref.get(activeMessageId).pipe(
            Effect.flatMap((active) => settle(job, active, exit)),
            Effect.catch((error) =>
              Effect.logError("Could not record a scheduled run outcome", errorForLog(error)),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.catch(() => Effect.void),
      Effect.annotateLogs({ scheduledJobId: job.id, discordChannelId: job.discordChannelId }),
      Effect.withSpan("SchedulerService.executeJob", {
        root: true,
        attributes: { "beansie.scheduled_job_id": job.id },
      }),
    );

  const launch = (executor: SchedulerExecutor, job: ScheduledJob) =>
    FiberSet.run(fibers, executeJob(executor, job), { startImmediately: false }).pipe(
      Effect.asVoid,
    );

  const runManually = Effect.fnUntraced(function* (id: number, channelId?: string) {
    const now = yield* DateTime.now;
    return yield* executorLock.withPermit(
      Effect.uninterruptible(
        requireExecutor.pipe(
          Effect.flatMap((executor) =>
            db.claimManualScheduledJob(id, now, channelId).pipe(
              Effect.flatMap(
                ManualClaim.$match({
                  Missing: () => Effect.fail(notFound(id)),
                  Running: () =>
                    Effect.fail(
                      new ScheduleError({
                        reason: "already_running",
                        message: `Schedule #${id} is already running.`,
                      }),
                    ),
                  Claimed: ({ job }) => launch(executor, job).pipe(Effect.as(job)),
                }),
              ),
            ),
          ),
        ),
      ),
    );
  });

  const runNow = Effect.fn("SchedulerService.runNow")((id: number) => runManually(id));

  const runNowForChannel = Effect.fn("SchedulerService.runNowForChannel")(
    (channelId: string, id: number) => runManually(id, channelId),
  );

  const claimDue = (job: ScheduledJob, now: DateTime.Utc) =>
    Effect.gen(function* () {
      if (job.nextRunAt === null) {
        return;
      }
      const expected = job.nextRunAt;
      yield* executorLock.withPermit(
        Effect.uninterruptible(
          Ref.get(executorRef).pipe(
            Effect.flatMap((executor) => {
              if (Option.isNone(executor)) {
                return Effect.void;
              }
              return db.claimScheduledJob(job.id, expected, now, nextRunAfter(job, now)).pipe(
                Effect.flatMap(
                  ScheduledClaim.$match({
                    Claimed: (claimed) => launch(executor.value, claimed.job),
                    Overlapped: () =>
                      Effect.logInfo(
                        "Skipped a scheduled run because the previous one is still running",
                      ),
                    Stale: () => Effect.void,
                  }),
                ),
              );
            }),
          ),
        ),
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.logError("Could not start a scheduled run", errorForLog(error)),
      ),
      Effect.annotateLogs({ scheduledJobId: job.id }),
    );

  const pollDue = Effect.gen(function* () {
    const executor = yield* Ref.get(executorRef);
    if (Option.isNone(executor)) {
      return;
    }
    const now = yield* DateTime.now;
    const due = yield* db.listDueScheduledJobs(now);
    yield* Effect.forEach(due, (job) => claimDue(job, now), { discard: true });
  }).pipe(
    Effect.catch((error) => Effect.logError("Could not poll scheduled jobs", errorForLog(error))),
  );

  const reconcileStartup = Effect.gen(function* () {
    if (yield* Ref.get(hasReconciled)) {
      return true;
    }
    const count = yield* db.reconcileInterruptedScheduledJobs();
    yield* Ref.set(hasReconciled, true);
    if (count > 0) {
      yield* Effect.logWarning("Marked scheduled runs interrupted by a restart", { count });
    }
    return true;
  }).pipe(
    Effect.catch((error) =>
      Effect.logError("Could not reconcile interrupted scheduled runs", errorForLog(error)).pipe(
        Effect.as(false),
      ),
    ),
  );

  const attachExecutor = Effect.fn("SchedulerService.attachExecutor")(function* (
    executor: SchedulerExecutor,
  ) {
    yield* executorLock.withPermit(
      Ref.set(executorRef, Option.some(executor)).pipe(Effect.andThen(isReady.open)),
    );
  });

  const detachExecutor = executorLock.withPermit(
    Ref.set(executorRef, Option.none<SchedulerExecutor>()).pipe(
      Effect.andThen(FiberSet.clear(fibers)),
    ),
  );

  yield* isReady.await.pipe(
    Effect.andThen(pollDue.pipe(Effect.repeat(Schedule.spaced(POLL_INTERVAL)))),
    Effect.forkScoped,
  );

  return {
    createJob,
    listJobs,
    setEnabled,
    deleteJob,
    runNow,
    runNowForChannel,
    fetchChannel,
    reconcileStartup,
    attachExecutor,
    detachExecutor,
    pollDue,
  };
});

export class SchedulerService extends Context.Service<
  SchedulerService,
  {
    readonly createJob: (
      input: NewSchedule,
      source: ScheduleChangeSource,
    ) => Effect.Effect<ScheduledJob, ScheduleError | DbError>;
    readonly listJobs: (channelId?: string) => Effect.Effect<ReadonlyArray<ScheduledJob>, DbError>;
    readonly setEnabled: (
      id: number,
      enabled: boolean,
      source: ScheduleChangeSource,
      channelId?: string,
    ) => Effect.Effect<ScheduledJob, ScheduleError | DbError>;
    readonly deleteJob: (
      id: number,
      source: ScheduleChangeSource,
      channelId?: string,
    ) => Effect.Effect<void, ScheduleError | DbError>;
    readonly runNow: (id: number) => Effect.Effect<ScheduledJob, ScheduleError | DbError>;
    readonly runNowForChannel: (
      channelId: string,
      id: number,
    ) => Effect.Effect<ScheduledJob, ScheduleError | DbError>;
    readonly fetchChannel: (channelId: string) => Effect.Effect<DiscordChannel, ScheduleError>;
    readonly reconcileStartup: Effect.Effect<boolean>;
    readonly attachExecutor: (executor: SchedulerExecutor) => Effect.Effect<void>;
    readonly detachExecutor: Effect.Effect<void>;
    readonly pollDue: Effect.Effect<void>;
  }
>()("@beansie/server/watchers/SchedulerService") {
  static readonly layer = Layer.effect(SchedulerService, makeScheduler);
}
