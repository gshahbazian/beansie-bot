import { Effect, Function, Layer, Match, Option, Schema, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api";

import { BrowseService } from "./browse/client.ts";
import { DiscordId } from "./discord-id.ts";
import { DiscordService } from "./discord/client.ts";
import { isSilentReply } from "./discord/format.ts";
import { DreamService, formatDreamFailure } from "./memory/dream.ts";
import { PiDurableService, TurnEvent } from "./runtime/pi-durable.ts";
import { GatewayDb } from "./storage/gateway-db.ts";
import type { BackendError } from "./runtime/models.ts";
import type { PiDurableError } from "./runtime/pi-durable.ts";
import {
  DreamRunStatus,
  ScheduledJobStatus,
  ScheduleKind,
  ThreadMode,
} from "./storage/gateway-db.ts";
import type { DbError } from "./storage/gateway-db.ts";
import { SchedulerService, toJobView } from "./watchers/scheduler.ts";
import type { ScheduleError } from "./watchers/scheduler.ts";

const LOOPBACK_HOST = /^(?:127\.0\.0\.1|\[::1\]|localhost)(?::\d{1,5})?$/iu;

const DiscordHealth = Schema.Struct({
  status: Schema.Literals(["disabled", "connecting", "ready", "disconnected"]),
  guildId: Schema.optionalKey(Schema.String),
  botUserId: Schema.optionalKey(Schema.String),
  pingMs: Schema.optionalKey(Schema.Number),
});

const BrowseHealth = Schema.Struct({
  status: Schema.Literals(["disabled", "idle", "connected", "error"]),
});

const healthFields = {
  service: Schema.Literal("beansie-bot"),
  uptimeSeconds: Schema.Number,
  database: Schema.Literals(["ok", "error"]),
  unfinishedTurns: Schema.NullOr(Schema.Number),
  discord: DiscordHealth,
  browse: BrowseHealth,
};

export const HealthOk = Schema.Struct({ status: Schema.Literal("ok"), ...healthFields });

export const HealthDegraded = Schema.Struct({
  status: Schema.Literal("degraded"),
  ...healthFields,
}).pipe(HttpApiSchema.status(503));

const ThinkingLevel = Schema.Literals(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

const SessionParams = { id: Schema.String };

const SessionSummary = Schema.Struct({
  sessionId: Schema.String,
  parentSessionId: Schema.NullOr(Schema.String),
  forkEntryId: Schema.NullOr(Schema.String),
  discordChannelId: Schema.NullOr(Schema.String),
});

const SessionDetail = Schema.Struct({
  sessionId: Schema.String,
  parentSessionId: Schema.NullOr(Schema.String),
  forkEntryId: Schema.NullOr(Schema.String),
  modelId: Schema.NullOr(Schema.String),
  thinkingLevel: ThinkingLevel,
  cwd: Schema.String,
  busy: Schema.Boolean,
  discordChannelId: Schema.NullOr(Schema.String),
  messages: Schema.Array(Schema.Struct({ entryId: Schema.String, message: Schema.Unknown })),
});

const CreatedSession = Schema.Struct({
  sessionId: Schema.String,
  modelId: Schema.NullOr(Schema.String),
  cwd: Schema.String,
  thinkingLevel: ThinkingLevel,
}).pipe(HttpApiSchema.status(201));

const ForkedSession = Schema.Struct({
  sessionId: Schema.String,
  parentSessionId: Schema.String,
  forkEntryId: Schema.String,
  modelId: Schema.NullOr(Schema.String),
  cwd: Schema.String,
}).pipe(HttpApiSchema.status(201));

const SessionModel = Schema.Struct({
  sessionId: Schema.String,
  modelId: Schema.NullOr(Schema.String),
  thinkingLevel: ThinkingLevel,
});

const TurnReply = Schema.Struct({
  sessionId: Schema.String,
  userEntryId: Schema.String,
  assistantEntryId: Schema.String,
  text: Schema.String,
});

const DreamRunInfo = Schema.Struct({
  id: Schema.Int,
  status: DreamRunStatus,
  startedAt: Schema.String,
  finishedAt: Schema.NullOr(Schema.String),
  gitCommitSha: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
});

const DreamStatus = Schema.Struct({
  enabled: Schema.Boolean,
  schedule: Schema.String,
  nextRunAt: Schema.NullOr(Schema.String),
  isRunning: Schema.Boolean,
  lastRun: Schema.NullOr(DreamRunInfo),
});

const DreamRunResult = Schema.Struct({
  runId: Schema.Int,
  status: Schema.Literals(["completed", "noop"]),
  gitCommitSha: Schema.NullOr(Schema.String),
  summary: Schema.String,
  diffStat: Schema.String,
  hasMore: Schema.Boolean,
});

const ScheduledJobView = Schema.Struct({
  id: Schema.Int,
  channelId: Schema.String,
  name: Schema.String,
  prompt: Schema.String,
  scheduleKind: ScheduleKind,
  cronExpr: Schema.NullOr(Schema.String),
  runAt: Schema.NullOr(Schema.String),
  threadMode: ThreadMode,
  modelOverride: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  nextRunAt: Schema.NullOr(Schema.String),
  lastRunAt: Schema.NullOr(Schema.String),
  lastStatus: Schema.NullOr(ScheduledJobStatus),
  lastError: Schema.NullOr(Schema.String),
  activeMessageId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

const CreatedSchedule = ScheduledJobView.pipe(HttpApiSchema.status(201));

const StartedSchedule = Schema.Struct({ started: ScheduledJobView }).pipe(
  HttpApiSchema.status(202),
);

const ScheduleParams = { id: Schema.String };

const SchedulePatch = Schema.Struct({ enabled: Schema.Boolean });

const decodeSchedulePatch = Schema.decodeUnknownEffect(SchedulePatch);

export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()(
  "InvalidRequest",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class NotFound extends Schema.TaggedError<NotFound>()(
  "NotFound",
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

export class TurnAborted extends Schema.TaggedError<TurnAborted>()(
  "TurnAborted",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

export class TurnFailed extends Schema.TaggedError<TurnFailed>()(
  "TurnFailed",
  { message: Schema.String },
  { httpApiStatus: 502 },
) {}

export class ServerError extends Schema.TaggedError<ServerError>()(
  "ServerError",
  { message: Schema.String },
  { httpApiStatus: 500 },
) {}

export class DreamBusy extends Schema.TaggedError<DreamBusy>()(
  "DreamBusy",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

export class DreamFailed extends Schema.TaggedError<DreamFailed>()(
  "DreamFailed",
  { message: Schema.String },
  { httpApiStatus: 502 },
) {}

export class ScheduleBusy extends Schema.TaggedError<ScheduleBusy>()(
  "ScheduleBusy",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

export class ServiceUnavailable extends Schema.TaggedError<ServiceUnavailable>()(
  "ServiceUnavailable",
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}

const ScheduleErrors = [InvalidRequest, NotFound, ScheduleBusy, ServiceUnavailable, ServerError];

const SessionErrors = [InvalidRequest, NotFound, TurnAborted, TurnFailed, ServerError];

type HttpError = InvalidRequest | NotFound | TurnAborted | TurnFailed | ServerError;

export class SystemGroup extends HttpApiGroup.make("system").add(
  HttpApiEndpoint.get("health", "/health", { success: [HealthOk, HealthDegraded] }),
) {}

export class SessionsGroup extends HttpApiGroup.make("sessions")
  .add(
    HttpApiEndpoint.get("list", "/sessions", {
      success: Schema.Struct({ sessions: Schema.Array(SessionSummary) }),
      error: SessionErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/sessions", {
      payload: Schema.Struct({
        modelId: Schema.optionalKey(Schema.String),
        cwd: Schema.optionalKey(Schema.String),
        thinkingLevel: Schema.optionalKey(ThinkingLevel),
        instructions: Schema.optionalKey(Schema.String),
      }),
      success: CreatedSession,
      error: SessionErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("get", "/sessions/:id", {
      params: SessionParams,
      success: SessionDetail,
      error: SessionErrors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("setModel", "/sessions/:id/model", {
      params: SessionParams,
      payload: Schema.Struct({
        modelId: Schema.String,
        thinkingLevel: Schema.optionalKey(ThinkingLevel),
      }),
      success: SessionModel,
      error: SessionErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("sendMessage", "/sessions/:id/messages", {
      params: SessionParams,
      payload: Schema.Struct({
        text: Schema.String,
        requestId: Schema.optionalKey(Schema.NonEmptyString),
      }),
      success: TurnReply,
      error: SessionErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("fork", "/sessions/:id/fork", {
      params: SessionParams,
      payload: Schema.Struct({
        entryId: Schema.String,
        modelId: Schema.optionalKey(Schema.String),
        cwd: Schema.optionalKey(Schema.String),
        thinkingLevel: Schema.optionalKey(ThinkingLevel),
      }),
      success: ForkedSession,
      error: SessionErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("stop", "/sessions/:id/stop", {
      params: SessionParams,
      success: Schema.Struct({ ok: Schema.Literal(true) }),
      error: SessionErrors,
    }),
  ) {}

export class DreamGroup extends HttpApiGroup.make("dream")
  .add(
    HttpApiEndpoint.get("status", "/dream", {
      success: DreamStatus,
      error: [ServerError],
    }),
  )
  .add(
    HttpApiEndpoint.patch("updateSchedule", "/dream/schedule", {
      payload: Schema.Struct({
        schedule: Schema.optionalKey(Schema.NullOr(Schema.String)),
        enabled: Schema.optionalKey(Schema.Boolean),
      }),
      success: DreamStatus,
      error: [InvalidRequest, ServerError],
    }),
  )
  .add(
    HttpApiEndpoint.post("run", "/dream", {
      success: DreamRunResult,
      error: [DreamBusy, DreamFailed],
    }),
  ) {}

export class SchedulesGroup extends HttpApiGroup.make("schedules")
  .add(
    HttpApiEndpoint.get("list", "/schedules", {
      query: { channelId: Schema.optionalKey(DiscordId) },
      success: Schema.Struct({ schedules: Schema.Array(ScheduledJobView) }),
      error: ScheduleErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/schedules", {
      payload: Schema.Struct({
        channelId: DiscordId,
        name: Schema.String,
        prompt: Schema.String,
        scheduleKind: ScheduleKind,
        cronExpr: Schema.optionalKey(Schema.String),
        runAt: Schema.optionalKey(Schema.String),
        threadMode: Schema.optionalKey(ThreadMode),
        modelOverride: Schema.optionalKey(Schema.String),
      }),
      success: CreatedSchedule,
      error: ScheduleErrors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("update", "/schedules/:id", {
      params: ScheduleParams,
      payload: Schema.Record(Schema.String, Schema.Unknown),
      success: ScheduledJobView,
      error: ScheduleErrors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("delete", "/schedules/:id", {
      params: ScheduleParams,
      success: Schema.Struct({ ok: Schema.Literal(true) }),
      error: ScheduleErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("run", "/schedules/:id/run", {
      params: ScheduleParams,
      success: StartedSchedule,
      error: ScheduleErrors,
    }),
  ) {}

export class BeansieApi extends HttpApi.make("beansie-bot")
  .add(SystemGroup)
  .add(SessionsGroup)
  .add(DreamGroup)
  .add(SchedulesGroup) {}

const piDurableErrors = {
  session_not_found: (message: string) => new NotFound({ message }),
  entry_not_found: (message: string) => new NotFound({ message }),
  turn_aborted: (message: string) => new TurnAborted({ message }),
  turn_failed: (message: string) => new TurnFailed({ message }),
  session_busy: (message: string) => new TurnAborted({ message }),
  harness_closed: () => new ServerError({ message: "The session runtime is shutting down" }),
  harness_failed: () => new ServerError({ message: "The session runtime failed" }),
} satisfies Record<PiDurableError["reason"], (message: string) => HttpError>;

const backendErrors = {
  invalid_model_id: (message: string) => new InvalidRequest({ message }),
  unknown_model: (message: string) => new InvalidRequest({ message }),
  catalog_unavailable: () => new ServerError({ message: "The model catalog is unavailable" }),
} satisfies Record<BackendError["reason"], (message: string) => HttpError>;

const toHttpError = (error: PiDurableError | BackendError | DbError | HttpError): HttpError =>
  Match.valueTags(error, {
    PiDurableError: ({ reason, message }) => piDurableErrors[reason](message),
    BackendError: ({ reason, message }) => backendErrors[reason](message),
    DbError: () => new ServerError({ message: "The gateway database failed" }),
    InvalidRequest: Function.identity,
    NotFound: Function.identity,
    TurnAborted: Function.identity,
    TurnFailed: Function.identity,
    ServerError: Function.identity,
  });

const asHttp = Effect.mapError(toHttpError);

const SystemGroupLive = HttpApiBuilder.group(BeansieApi, "system", (handlers) =>
  Effect.gen(function* () {
    const discord = yield* DiscordService;
    const browse = yield* BrowseService;
    const db = yield* GatewayDb;
    const bootedAt = yield* Effect.sync(() => process.hrtime.bigint());

    const checkDatabase = Effect.gen(function* () {
      yield* db.ping();
      return yield* db.listUnfinishedTurns();
    }).pipe(
      Effect.map((turns) => ({ database: "ok" as const, unfinishedTurns: turns.length })),
      Effect.catch((error) =>
        Effect.logWarning("Health check could not reach the gateway database", {
          operation: error.operation,
        }).pipe(Effect.as({ database: "error" as const, unfinishedTurns: null })),
      ),
    );

    const health = Effect.gen(function* () {
      const now = yield* Effect.sync(() => process.hrtime.bigint());
      const { database, unfinishedTurns } = yield* checkDatabase;
      const discordHealth = yield* discord.getHealth();
      const isDiscordHealthy =
        discordHealth.status === "ready" || discordHealth.status === "disabled";
      const fields = {
        service: "beansie-bot" as const,
        uptimeSeconds: Number((now - bootedAt) / 1_000_000_000n),
        database,
        unfinishedTurns,
        discord: discordHealth,
        browse: yield* browse.getHealth(),
      };
      if (database === "ok" && isDiscordHealthy) {
        return HealthOk.make({ status: "ok", ...fields });
      }
      return HealthDegraded.make({ status: "degraded", ...fields });
    });

    return handlers.handle("health", () => health);
  }),
);

const SessionsGroupLive = HttpApiBuilder.group(BeansieApi, "sessions", (handlers) =>
  Effect.gen(function* () {
    const pi = yield* PiDurableService;
    const db = yield* GatewayDb;
    const discord = yield* DiscordService;

    const findBinding = Effect.fnUntraced(function* (sessionId: string) {
      const bindings = yield* db.listChannelSessions();
      return Option.fromUndefinedOr(bindings.find((binding) => binding.sessionId === sessionId));
    });

    const requireSession = Effect.fnUntraced(function* (sessionId: string) {
      const info = yield* pi.getSession(sessionId);
      if (Option.isNone(info)) {
        return yield* new NotFound({ message: `Unknown session "${sessionId}"` });
      }
      return info.value;
    });

    const list = Effect.gen(function* () {
      const [sessions, bindings] = yield* Effect.all([pi.listSessions(), db.listChannelSessions()]);
      const channelBySession = new Map(
        bindings.map((binding) => [binding.sessionId, binding.discordChannelId]),
      );
      return {
        sessions: sessions.map((session) => ({
          ...session,
          discordChannelId: channelBySession.get(session.sessionId) ?? null,
        })),
      };
    });

    const create = Effect.fnUntraced(function* (payload: {
      readonly modelId?: string;
      readonly cwd?: string;
      readonly thinkingLevel?: typeof ThinkingLevel.Type;
      readonly instructions?: string;
    }) {
      const { modelId, ...agent } = payload;
      const sessionId = yield* pi.createSession({ ...agent, sessionModelOverride: modelId });
      const info = yield* requireSession(sessionId);
      return CreatedSession.make({
        sessionId,
        modelId: info.modelId,
        cwd: info.cwd,
        thinkingLevel: info.thinkingLevel,
      });
    });

    const get = Effect.fnUntraced(function* (sessionId: string) {
      const info = yield* requireSession(sessionId);
      const binding = yield* findBinding(sessionId);
      const { sessionId: _, ...details } = info;
      return {
        sessionId,
        ...details,
        discordChannelId: Option.match(binding, {
          onNone: () => null,
          onSome: ({ discordChannelId }) => discordChannelId,
        }),
      };
    });

    const updateBoundModel = Effect.fnUntraced(function* (
      sessionId: string,
      channelId: string,
      modelId: string,
      thinkingLevel: typeof ThinkingLevel.Type | undefined,
    ) {
      const current = yield* db.getChannelSession(channelId);
      const isStillBound = Option.exists(current, (binding) => binding.sessionId === sessionId);
      yield* pi.setModel(sessionId, modelId, thinkingLevel);
      const info = yield* requireSession(sessionId);
      if (isStillBound && info.modelId !== null) {
        yield* db.setModelOverride(channelId, info.modelId);
      }
      return info;
    });

    const setModel = Effect.fnUntraced(function* (
      sessionId: string,
      modelId: string,
      thinkingLevel: typeof ThinkingLevel.Type | undefined,
    ) {
      const binding = yield* findBinding(sessionId);
      if (Option.isNone(binding)) {
        yield* pi.setModel(sessionId, modelId, thinkingLevel);
        return yield* requireSession(sessionId);
      }
      const channelId = binding.value.discordChannelId;
      return yield* discord.withChannelLock(
        channelId,
        Effect.uninterruptible(updateBoundModel(sessionId, channelId, modelId, thinkingLevel)),
      );
    });

    const sendMessage = Effect.fnUntraced(function* (
      sessionId: string,
      text: string,
      requestId: string | undefined,
    ) {
      if (text.trim() === "") {
        return yield* new InvalidRequest({ message: "text must not be empty" });
      }
      const options = requestId === undefined ? {} : { requestId: `http:${requestId}` };
      const binding = yield* db.findChannelBySession(sessionId);
      if (Option.isSome(binding)) {
        const { parentChannelId, discordChannelId } = binding.value;
        yield* pi.syncBoundWorkspace(sessionId, parentChannelId ?? discordChannelId);
      }
      const events = yield* pi.startTurn(sessionId, text, options);
      const collected = yield* Stream.runCollect(events);
      const accepted = collected.find(TurnEvent.$is("Accepted"));
      const completed = collected.find(TurnEvent.$is("Completed"));
      if (accepted === undefined || completed === undefined) {
        return yield* new TurnFailed({ message: "The turn ended without an answer" });
      }
      return {
        sessionId,
        userEntryId: accepted.entryId,
        assistantEntryId: completed.entryId,
        text: isSilentReply(completed.text) ? "" : completed.text,
      };
    }, Effect.scoped);

    const fork = Effect.fnUntraced(function* (
      parentSessionId: string,
      payload: {
        readonly entryId: string;
        readonly modelId?: string;
        readonly cwd?: string;
        readonly thinkingLevel?: typeof ThinkingLevel.Type;
      },
    ) {
      const { entryId, ...options } = payload;
      const sessionId = yield* pi.forkSession(parentSessionId, entryId, options);
      const info = yield* requireSession(sessionId);
      return ForkedSession.make({
        sessionId,
        parentSessionId,
        forkEntryId: entryId,
        modelId: info.modelId,
        cwd: info.cwd,
      });
    });

    const stop = Effect.fnUntraced(function* (sessionId: string) {
      yield* pi.abortTurn(sessionId);
      return { ok: true as const };
    });

    return handlers
      .handle("list", () => asHttp(list))
      .handle("create", ({ payload }) => asHttp(create(payload)))
      .handle("get", ({ params }) => asHttp(get(params.id)))
      .handle("setModel", ({ params, payload }) =>
        asHttp(setModel(params.id, payload.modelId, payload.thinkingLevel)),
      )
      .handle("sendMessage", ({ params, payload }) =>
        asHttp(sendMessage(params.id, payload.text, payload.requestId)),
      )
      .handle("fork", ({ params, payload }) => asHttp(fork(params.id, payload)))
      .handle("stop", ({ params }) => asHttp(stop(params.id)));
  }),
);

const databaseFailed = () => new ServerError({ message: "The gateway database failed" });

const DreamGroupLive = HttpApiBuilder.group(BeansieApi, "dream", (handlers) =>
  Effect.gen(function* () {
    const dream = yield* DreamService;

    const run = dream.runNow().pipe(
      Effect.mapError((error) =>
        Match.valueTags(error, {
          DreamAlreadyRunningError: ({ message }) => new DreamBusy({ message }),
          DreamError: (failure) => new DreamFailed({ message: formatDreamFailure(failure) }),
        }),
      ),
    );

    return handlers
      .handle("status", () => dream.status().pipe(Effect.mapError(databaseFailed)))
      .handle("updateSchedule", ({ payload }) =>
        dream.updateSchedule(payload).pipe(
          Effect.mapError((error) =>
            Match.valueTags(error, {
              InvalidDreamSchedule: ({ message }) => new InvalidRequest({ message }),
              DbError: databaseFailed,
            }),
          ),
        ),
      )
      .handle("run", () => run);
  }),
);

type ScheduleHttpError =
  | InvalidRequest
  | NotFound
  | ScheduleBusy
  | ServiceUnavailable
  | ServerError;

const scheduleErrors = {
  invalid: (message: string) => new InvalidRequest({ message }),
  not_found: (message: string) => new NotFound({ message }),
  already_running: (message: string) => new ScheduleBusy({ message }),
  not_ready: (message: string) => new ServiceUnavailable({ message }),
} satisfies Record<ScheduleError["reason"], (message: string) => ScheduleHttpError>;

const toScheduleHttpError = (error: ScheduleError | DbError | InvalidRequest | NotFound) =>
  Match.valueTags(error, {
    ScheduleError: ({ reason, message }): ScheduleHttpError => scheduleErrors[reason](message),
    DbError: databaseFailed,
    InvalidRequest: Function.identity,
    NotFound: Function.identity,
  });

const parseScheduleId = Effect.fnUntraced(function* (id: string) {
  const parsed = Number(id);
  if (!/^\d+$/u.test(id) || !Number.isSafeInteger(parsed)) {
    return yield* new NotFound({ message: `No schedule #${id}.` });
  }
  return parsed;
});

const SchedulesGroupLive = HttpApiBuilder.group(BeansieApi, "schedules", (handlers) =>
  Effect.gen(function* () {
    const scheduler = yield* SchedulerService;

    const update = Effect.fnUntraced(function* (rawId: string, payload: unknown) {
      const id = yield* parseScheduleId(rawId);
      const { enabled } = yield* decodeSchedulePatch(payload, { onExcessProperty: "error" }).pipe(
        Effect.mapError(
          () =>
            new InvalidRequest({ message: "PATCH /schedules/:id takes only { enabled: boolean }" }),
        ),
      );
      return toJobView(yield* scheduler.setEnabled(id, enabled, "HTTP"));
    });

    return handlers
      .handle("list", ({ query }) =>
        scheduler.listJobs(query.channelId).pipe(
          Effect.map((jobs) => ({ schedules: jobs.map(toJobView) })),
          Effect.mapError(toScheduleHttpError),
        ),
      )
      .handle("create", ({ payload }) => {
        const { channelId, ...rest } = payload;
        return scheduler.createJob({ ...rest, discordChannelId: channelId }, "HTTP").pipe(
          Effect.map((job) => CreatedSchedule.make(toJobView(job))),
          Effect.mapError(toScheduleHttpError),
        );
      })
      .handle("update", ({ params, payload }) =>
        update(params.id, payload).pipe(Effect.mapError(toScheduleHttpError)),
      )
      .handle("delete", ({ params }) =>
        parseScheduleId(params.id).pipe(
          Effect.flatMap((id) => scheduler.deleteJob(id, "HTTP")),
          Effect.as({ ok: true as const }),
          Effect.mapError(toScheduleHttpError),
        ),
      )
      .handle("run", ({ params }) =>
        parseScheduleId(params.id).pipe(
          Effect.flatMap((id) => scheduler.runNow(id)),
          Effect.map((job) => StartedSchedule.make({ started: toJobView(job) })),
          Effect.mapError(toScheduleHttpError),
        ),
      );
  }),
);

const isForbidden = (request: HttpServerRequest.HttpServerRequest) => {
  const { host, origin } = request.headers;
  if (host !== undefined && !LOOPBACK_HOST.test(host)) {
    return true;
  }
  return origin !== undefined || request.headers["sec-fetch-site"] === "cross-site";
};

export const LoopbackGuardLayer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (isForbidden(request)) {
        return HttpServerResponse.text("Forbidden", { status: 403 });
      }
      return yield* httpEffect;
    }),
  { global: true },
);

export const BeansieApiLayer = HttpApiBuilder.layer(BeansieApi).pipe(
  Layer.provide([SystemGroupLive, SessionsGroupLive, DreamGroupLive, SchedulesGroupLive]),
);
