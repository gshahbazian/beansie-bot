import { SqliteClient } from "@effect/sql-sqlite-node";
import {
  Context,
  Data,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  String as Str,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import type { PlatformError } from "effect";
import type { SqlError } from "effect/sql";

import { AppConfig } from "../config.ts";
import { DiscordId } from "../discord-id.ts";
import { runGatewayMigrations } from "./gateway-migrations.ts";
import { MessageRecord } from "./message-record.ts";

const DEFAULT_SEARCH_LIMIT = 20;
const DREAM_SEED_WINDOW = "24 hours";
const SQLITE_ERROR_CODE = 1;

class StaleCursorUpdate extends Data.TaggedError("StaleCursorUpdate")<Record<never, never>> {}

const CursorUpdate = Schema.Struct({ discordChannelId: DiscordId, messageId: DiscordId });
const encodeCursorUpdate = Schema.encodeEffect(CursorUpdate);

export const ChannelSession = Schema.Struct({
  discordChannelId: DiscordId,
  sessionId: Schema.NonEmptyString,
  parentChannelId: Schema.NullOr(DiscordId),
  parentSessionId: Schema.NullOr(Schema.String),
  forkEntryId: Schema.NullOr(Schema.String),
  sourceChannelId: Schema.NullOr(DiscordId),
  kind: Schema.Literals(["channel", "fork", "fresh", "scheduled", "t3_code"]),
  modelOverride: Schema.NullOr(Schema.String),
  catchupCursorMessageId: Schema.NullOr(DiscordId),
  createdAt: Schema.DateTimeUtcFromString,
});

export type ChannelSession = typeof ChannelSession.Type;

export const DiscordTurn = Schema.Struct({
  discordMessageId: DiscordId,
  discordChannelId: DiscordId,
  sessionId: Schema.NonEmptyString,
  replyMessageId: Schema.NullOr(DiscordId),
  createdAt: Schema.DateTimeUtcFromString,
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});

export type DiscordTurn = typeof DiscordTurn.Type;

export type NewChannelSession = Omit<ChannelSession, "catchupCursorMessageId" | "createdAt">;

export type NewDiscordTurn = Pick<
  DiscordTurn,
  "discordMessageId" | "discordChannelId" | "sessionId"
>;

const PassiveNoteKey = Schema.Struct({
  discordChannelId: DiscordId,
  requestId: Schema.NonEmptyString,
});
const PassiveNote = Schema.Struct({ ...PassiveNoteKey.fields, content: Schema.String });
export type PassiveNote = typeof PassiveNote.Type;

export const DreamRunStatus = Schema.Literals(["inferring", "applying", "completed", "failed"]);

export const DreamRun = Schema.Struct({
  id: Schema.Int,
  startedAt: Schema.DateTimeUtcFromString,
  finishedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  baseSha: Schema.NullOr(Schema.String),
  batchStartRowid: Schema.Int,
  batchEndRowid: Schema.Int,
  gitCommitSha: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
  status: DreamRunStatus,
  errorCode: Schema.NullOr(Schema.String),
});

export type DreamRun = typeof DreamRun.Type;

export const DreamState = Schema.Struct({
  enabledAt: Schema.DateTimeUtcFromString,
  lastProcessedRowid: Schema.Int,
  lastOverdueAlertAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  scheduleExpr: Schema.NullOr(Schema.String),
  scheduleEnabled: Schema.NullOr(Schema.BooleanFromBit),
});

export type DreamState = typeof DreamState.Type;

export const DreamMessage = Schema.Struct({ rowid: Schema.Int, ...MessageRecord.fields });

export type DreamMessage = typeof DreamMessage.Type;

export interface DreamSchedule {
  readonly scheduleExpr: string | null;
  readonly scheduleEnabled: boolean | null;
}

export interface NewDreamRun {
  readonly baseSha: string;
  readonly batchStartRowid: number;
  readonly batchEndRowid: number;
}

export interface CompletedDreamRun {
  readonly gitCommitSha: string | null;
  readonly batchEndRowid: number;
  readonly summary: string | null;
}

export const ScheduleKind = Schema.Literals(["cron", "once"]);

export type ScheduleKind = typeof ScheduleKind.Type;

export const ThreadMode = Schema.Literals(["new_thread", "channel"]);

export type ThreadMode = typeof ThreadMode.Type;

export const ScheduledJobStatus = Schema.Literals([
  "running",
  "completed",
  "failed",
  "interrupted",
]);

export type ScheduledJobStatus = typeof ScheduledJobStatus.Type;

export const TurnSettlement = Schema.Literals([
  "completed",
  "failed",
  "stopped",
  "interrupted",
  "rejected",
  "skipped",
  "undeliverable",
  "undelivered",
  "message_deleted",
  "disallowed",
  "recovery_failed",
]);

export type TurnSettlement = typeof TurnSettlement.Type;

export const ScheduledJob = Schema.Struct({
  id: Schema.Int,
  discordChannelId: DiscordId,
  name: Schema.String,
  prompt: Schema.String,
  scheduleKind: ScheduleKind,
  cronExpr: Schema.NullOr(Schema.String),
  runAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  threadMode: ThreadMode,
  modelOverride: Schema.NullOr(Schema.String),
  enabled: Schema.BooleanFromBit,
  nextRunAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  lastRunAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  lastStatus: Schema.NullOr(ScheduledJobStatus),
  lastError: Schema.NullOr(Schema.String),
  activeMessageId: Schema.NullOr(DiscordId),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
});

export type ScheduledJob = typeof ScheduledJob.Type;

export type NewScheduledJob = Pick<
  ScheduledJob,
  | "discordChannelId"
  | "name"
  | "prompt"
  | "scheduleKind"
  | "cronExpr"
  | "runAt"
  | "threadMode"
  | "modelOverride"
  | "nextRunAt"
>;

export type ScheduledClaim = Data.TaggedEnum<{
  readonly Claimed: { readonly job: ScheduledJob };
  readonly Overlapped: { readonly job: ScheduledJob };
  readonly Stale: Record<never, never>;
}>;

export const ScheduledClaim = Data.taggedEnum<ScheduledClaim>();

export type ManualClaim = Data.TaggedEnum<{
  readonly Claimed: { readonly job: ScheduledJob };
  readonly Running: Record<never, never>;
  readonly Missing: Record<never, never>;
}>;

export const ManualClaim = Data.taggedEnum<ManualClaim>();

export interface SearchHistoryOptions {
  readonly discordChannelId?: string | undefined;
  readonly limit?: number | undefined;
}

export class DbError extends Schema.TaggedError<DbError>()("DbError", {
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

const toDbError = (operation: string) =>
  Effect.mapError(
    (cause: Error) =>
      new DbError({ operation, message: `${operation} failed: ${cause.message}`, cause }),
  );

const Limit = Schema.Int.check(Schema.isGreaterThan(0));

const toLiteralFtsQuery = (query: string) =>
  query
    .split(/\s+/u)
    .filter((word) => word !== "")
    .map((word) => `"${word.replaceAll('"', '""')}"`)
    .join(" ");

const isFtsSyntaxError = (error: SqlError.SqlError) => {
  const cause = error.reason.cause;
  return (
    typeof cause === "object" &&
    cause !== null &&
    "errcode" in cause &&
    cause.errcode === SQLITE_ERROR_CODE
  );
};

const makeGatewayDb = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findWorkspace = SqlSchema.findOneOption({
    Request: DiscordId,
    Result: Schema.Struct({ directory: Schema.NonEmptyString }),
    execute: (id) => sql`SELECT directory FROM channel_workspaces WHERE discord_channel_id = ${id}`,
  });

  const getWorkspace = (id: string) =>
    findWorkspace(id).pipe(
      Effect.map(Option.map(({ directory }) => directory)),
      toDbError("getWorkspace"),
    );

  const reserveWorkspace = (
    id: string,
    directory: string,
    create: Effect.Effect<void, PlatformError.PlatformError>,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql`
            INSERT INTO channel_workspaces (discord_channel_id, directory) VALUES (${id}, ${directory})
            ON CONFLICT DO NOTHING RETURNING directory
          `;
          if (rows.length === 0) {
            return false;
          }
          yield* create;
          return true;
        }),
      )
      .pipe(
        Effect.catchTag("SqlError", (cause) =>
          Effect.fail(
            new DbError({ operation: "reserveWorkspace", message: cause.message, cause }),
          ),
        ),
      );

  const findChannelSession = SqlSchema.findOneOption({
    Request: DiscordId,
    Result: ChannelSession,
    execute: (id) => sql`SELECT * FROM channel_sessions WHERE discord_channel_id = ${id}`,
  });

  const writeChannelSession = SqlSchema.findOne({
    Request: ChannelSession,
    Result: ChannelSession,
    execute: (session) => sql`
      INSERT INTO channel_sessions ${sql.insert(session)}
      ON CONFLICT (discord_channel_id) DO UPDATE SET
        session_id = excluded.session_id,
        parent_channel_id = excluded.parent_channel_id,
        parent_session_id = excluded.parent_session_id,
        fork_entry_id = excluded.fork_entry_id,
        source_channel_id = excluded.source_channel_id,
        kind = excluded.kind,
        model_override = excluded.model_override
      RETURNING *
    `,
  });

  const updateModelOverride = SqlSchema.findOneOption({
    Request: Schema.Struct({
      discordChannelId: DiscordId,
      modelOverride: Schema.NullOr(Schema.String),
    }),
    Result: ChannelSession,
    execute: ({ discordChannelId, modelOverride }) => sql`
      UPDATE channel_sessions SET model_override = ${modelOverride}
      WHERE discord_channel_id = ${discordChannelId}
      RETURNING *
    `,
  });

  const findChannelSessions = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ChannelSession,
    execute: () => sql`SELECT * FROM channel_sessions ORDER BY created_at, discord_channel_id`,
  });

  const writeMessage = SqlSchema.void({
    Request: MessageRecord,
    execute: (message) => sql`
      INSERT INTO message_map ${sql.insert(message)}
      ON CONFLICT (discord_message_id) DO UPDATE SET
        discord_channel_id = excluded.discord_channel_id,
        session_id = excluded.session_id,
        entry_id = excluded.entry_id,
        role = excluded.role,
        content_text = excluded.content_text,
        created_at = excluded.created_at
    `,
  });

  const findMessage = SqlSchema.findOneOption({
    Request: DiscordId,
    Result: MessageRecord,
    execute: (id) => sql`SELECT * FROM message_map WHERE discord_message_id = ${id}`,
  });

  const countEntryMessages = SqlSchema.findOne({
    Request: Schema.Struct({ sessionId: Schema.NonEmptyString, entryId: Schema.NonEmptyString }),
    Result: Schema.Struct({ count: Schema.Number }),
    execute: ({ sessionId, entryId }) => sql`
      SELECT COUNT(*) AS count FROM message_map
      WHERE session_id = ${sessionId} AND entry_id = ${entryId}
    `,
  });

  const findRecentMessages = SqlSchema.findAll({
    Request: Schema.Struct({ discordChannelId: DiscordId, limit: Limit }),
    Result: MessageRecord,
    execute: ({ discordChannelId, limit }) => sql`
      SELECT * FROM (
        SELECT * FROM message_map
        WHERE discord_channel_id = ${discordChannelId}
        ORDER BY created_at DESC, CAST(discord_message_id AS INTEGER) DESC
        LIMIT ${limit}
      )
      ORDER BY created_at, CAST(discord_message_id AS INTEGER)
    `,
  });

  const matchMessages = SqlSchema.findAll({
    Request: Schema.Struct({
      query: Schema.String,
      discordChannelId: Schema.NullOr(DiscordId),
      limit: Limit,
    }),
    Result: MessageRecord,
    execute: ({ query, discordChannelId, limit }) => sql`
      SELECT message_map.* FROM message_fts
      JOIN message_map ON message_map.discord_message_id = CAST(message_fts.rowid AS TEXT)
      WHERE message_fts MATCH ${query}
        AND (${discordChannelId} IS NULL OR message_map.discord_channel_id = ${discordChannelId})
      ORDER BY message_fts.rank, message_map.created_at DESC
      LIMIT ${limit}
    `,
  });

  const insertTurn = SqlSchema.findOneOption({
    Request: DiscordTurn,
    Result: DiscordTurn,
    execute: (turn) => sql`
      INSERT INTO discord_turns ${sql.insert(turn)}
      ON CONFLICT (discord_message_id) DO NOTHING
      RETURNING *
    `,
  });

  const updateTurnReply = SqlSchema.void({
    Request: Schema.Struct({ discordMessageId: DiscordId, replyMessageId: DiscordId }),
    execute: ({ discordMessageId, replyMessageId }) => sql`
      UPDATE discord_turns SET reply_message_id = ${replyMessageId}
      WHERE discord_message_id = ${discordMessageId}
    `,
  });

  const updateTurnCompleted = SqlSchema.void({
    Request: Schema.Struct({
      discordMessageId: DiscordId,
      completedAt: Schema.DateTimeUtcFromString,
    }),
    execute: ({ discordMessageId, completedAt }) => sql`
      UPDATE discord_turns SET completed_at = ${completedAt}
      WHERE discord_message_id = ${discordMessageId} AND completed_at IS NULL
    `,
  });

  const findTurn = SqlSchema.findOneOption({
    Request: DiscordId,
    Result: DiscordTurn,
    execute: (id) => sql`SELECT * FROM discord_turns WHERE discord_message_id = ${id}`,
  });

  const findUnfinishedTurns = SqlSchema.findAll({
    Request: Schema.Void,
    Result: DiscordTurn,
    execute: () => sql`
      SELECT * FROM discord_turns
      WHERE completed_at IS NULL
      ORDER BY created_at, CAST(discord_message_id AS INTEGER)
    `,
  });

  const findUnfinishedTurn = SqlSchema.findOneOption({
    Request: DiscordId,
    Result: DiscordTurn,
    execute: (id) => sql`
      SELECT * FROM discord_turns
      WHERE completed_at IS NULL AND (discord_message_id = ${id} OR reply_message_id = ${id})
    `,
  });

  const insertPassiveNote = SqlSchema.void({
    Request: PassiveNote,
    execute: (note) => sql`
      INSERT INTO passive_notes ${sql.insert(note)}
      ON CONFLICT (discord_channel_id, request_id) DO NOTHING
    `,
  });

  const findPendingPassiveNotes = SqlSchema.findAll({
    Request: Schema.Struct({ discordChannelId: DiscordId, claimedBy: Schema.NullOr(DiscordId) }),
    Result: PassiveNote,
    execute: ({ discordChannelId, claimedBy }) => sql`
      SELECT discord_channel_id, request_id, content FROM passive_notes
      WHERE discord_channel_id = ${discordChannelId}
        AND claimed_by IS ${claimedBy}
        AND content IS NOT NULL
      ORDER BY id
    `,
  });

  const markPassiveNoteDelivered = SqlSchema.void({
    Request: PassiveNoteKey,
    execute: ({ discordChannelId, requestId }) => sql`
      UPDATE passive_notes SET content = NULL
      WHERE discord_channel_id = ${discordChannelId} AND request_id = ${requestId}
        AND claimed_by IS NULL
    `,
  });

  const findChannelSessionBySession = SqlSchema.findOneOption({
    Request: Schema.NonEmptyString,
    Result: ChannelSession,
    execute: (sessionId) => sql`
      SELECT * FROM channel_sessions WHERE session_id = ${sessionId}
      ORDER BY created_at DESC, discord_channel_id
      LIMIT 1
    `,
  });

  const settleJobByMessage = SqlSchema.void({
    Request: Schema.Struct({
      activeMessageId: DiscordId,
      lastStatus: ScheduledJobStatus,
      lastError: Schema.NullOr(Schema.String),
      updatedAt: Schema.DateTimeUtcFromString,
    }),
    execute: ({ activeMessageId, lastStatus, lastError, updatedAt }) => sql`
      UPDATE scheduled_jobs
      SET last_status = ${lastStatus}, last_error = ${lastError}, active_message_id = NULL,
        updated_at = ${updatedAt}
      WHERE active_message_id = ${activeMessageId} AND last_status = 'running'
    `,
  });

  const ChannelScope = Schema.NullOr(DiscordId);

  const findScheduledJobs = SqlSchema.findAll({
    Request: ChannelScope,
    Result: ScheduledJob,
    execute: (channelId) => sql`
      SELECT * FROM scheduled_jobs
      WHERE (${channelId} IS NULL OR discord_channel_id = ${channelId})
      ORDER BY id
    `,
  });

  const findScheduledJob = SqlSchema.findOneOption({
    Request: Schema.Struct({ id: Schema.Int, channelId: ChannelScope }),
    Result: ScheduledJob,
    execute: ({ id, channelId }) => sql`
      SELECT * FROM scheduled_jobs
      WHERE id = ${id} AND (${channelId} IS NULL OR discord_channel_id = ${channelId})
    `,
  });

  const findScheduledJobByMessage = SqlSchema.findOneOption({
    Request: DiscordId,
    Result: ScheduledJob,
    execute: (activeMessageId) => sql`
      SELECT * FROM scheduled_jobs WHERE active_message_id = ${activeMessageId}
    `,
  });

  const findDueScheduledJobs = SqlSchema.findAll({
    Request: Schema.DateTimeUtcFromString,
    Result: ScheduledJob,
    execute: (now) => sql`
      SELECT * FROM scheduled_jobs
      WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ${now}
      ORDER BY next_run_at, id
    `,
  });

  const insertScheduledJob = SqlSchema.findOne({
    Request: ScheduledJob.mapFields((fields) => {
      const { id: _, ...rest } = fields;
      return rest;
    }),
    Result: ScheduledJob,
    execute: (job) => sql`INSERT INTO scheduled_jobs ${sql.insert(job)} RETURNING *`,
  });

  const writeScheduledJobPaused = SqlSchema.findOneOption({
    Request: Schema.Struct({
      id: Schema.Int,
      channelId: ChannelScope,
      updatedAt: Schema.DateTimeUtcFromString,
    }),
    Result: ScheduledJob,
    execute: ({ id, channelId, updatedAt }) => sql`
      UPDATE scheduled_jobs
      SET enabled = 0, next_run_at = NULL, updated_at = ${updatedAt}
      WHERE id = ${id} AND (${channelId} IS NULL OR discord_channel_id = ${channelId})
      RETURNING *
    `,
  });

  const writeScheduledJobResumed = SqlSchema.findOneOption({
    Request: Schema.Struct({
      id: Schema.Int,
      channelId: ChannelScope,
      nextRunAt: Schema.DateTimeUtcFromString,
      updatedAt: Schema.DateTimeUtcFromString,
    }),
    Result: ScheduledJob,
    execute: ({ id, channelId, nextRunAt, updatedAt }) => sql`
      UPDATE scheduled_jobs
      SET enabled = 1, next_run_at = ${nextRunAt}, updated_at = ${updatedAt}
      WHERE id = ${id} AND (${channelId} IS NULL OR discord_channel_id = ${channelId})
        AND enabled = 0
        AND (
          schedule_kind = 'cron'
          OR (
            (last_status IS NULL OR last_status != 'running')
            AND run_at IS NOT NULL AND run_at > ${updatedAt}
          )
        )
      RETURNING *
    `,
  });

  const removeScheduledJob = SqlSchema.findOneOption({
    Request: Schema.Struct({ id: Schema.Int, channelId: ChannelScope }),
    Result: Schema.Struct({ id: Schema.Int }),
    execute: ({ id, channelId }) => sql`
      DELETE FROM scheduled_jobs
      WHERE id = ${id} AND (${channelId} IS NULL OR discord_channel_id = ${channelId})
      RETURNING id
    `,
  });

  const DueClaim = Schema.Struct({
    id: Schema.Int,
    expectedNextRunAt: Schema.DateTimeUtcFromString,
    now: Schema.DateTimeUtcFromString,
    nextRunAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  });

  const advanceOverlappedJob = SqlSchema.findOneOption({
    Request: DueClaim,
    Result: ScheduledJob,
    execute: ({ id, expectedNextRunAt, now, nextRunAt }) => sql`
      UPDATE scheduled_jobs
      SET next_run_at = ${nextRunAt},
        enabled = CASE WHEN ${nextRunAt} IS NULL THEN 0 ELSE 1 END,
        updated_at = ${now}
      WHERE id = ${id} AND enabled = 1 AND next_run_at = ${expectedNextRunAt}
        AND next_run_at <= ${now} AND last_status = 'running'
      RETURNING *
    `,
  });

  const claimDueJob = SqlSchema.findOneOption({
    Request: DueClaim,
    Result: ScheduledJob,
    execute: ({ id, expectedNextRunAt, now, nextRunAt }) => sql`
      UPDATE scheduled_jobs
      SET last_status = 'running', last_run_at = ${now}, last_error = NULL,
        active_message_id = NULL, next_run_at = ${nextRunAt},
        enabled = CASE WHEN ${nextRunAt} IS NULL THEN 0 ELSE 1 END,
        updated_at = ${now}
      WHERE id = ${id} AND enabled = 1 AND next_run_at = ${expectedNextRunAt}
        AND next_run_at <= ${now} AND (last_status IS NULL OR last_status != 'running')
      RETURNING *
    `,
  });

  const claimManualJob = SqlSchema.findOneOption({
    Request: Schema.Struct({
      id: Schema.Int,
      channelId: ChannelScope,
      now: Schema.DateTimeUtcFromString,
    }),
    Result: ScheduledJob,
    execute: ({ id, channelId, now }) => sql`
      UPDATE scheduled_jobs
      SET last_status = 'running', last_run_at = ${now}, last_error = NULL,
        active_message_id = NULL, updated_at = ${now}
      WHERE id = ${id} AND (${channelId} IS NULL OR discord_channel_id = ${channelId})
        AND (last_status IS NULL OR last_status != 'running')
      RETURNING *
    `,
  });

  const writeJobActiveMessage = SqlSchema.void({
    Request: Schema.Struct({
      id: Schema.Int,
      activeMessageId: DiscordId,
      updatedAt: Schema.DateTimeUtcFromString,
    }),
    execute: ({ id, activeMessageId, updatedAt }) => sql`
      UPDATE scheduled_jobs SET active_message_id = ${activeMessageId}, updated_at = ${updatedAt}
      WHERE id = ${id} AND last_status = 'running' AND active_message_id IS NULL
    `,
  });

  const writeJobStatus = SqlSchema.void({
    Request: Schema.Struct({
      id: Schema.Int,
      expectedActiveMessageId: Schema.NullOr(DiscordId),
      lastStatus: ScheduledJobStatus,
      lastError: Schema.NullOr(Schema.String),
      updatedAt: Schema.DateTimeUtcFromString,
    }),
    execute: ({ id, expectedActiveMessageId, lastStatus, lastError, updatedAt }) => sql`
      UPDATE scheduled_jobs
      SET last_status = ${lastStatus}, last_error = ${lastError}, active_message_id = NULL,
        updated_at = ${updatedAt}
      WHERE id = ${id} AND last_status = 'running'
        AND active_message_id IS ${expectedActiveMessageId}
        AND NOT EXISTS (
          SELECT 1 FROM discord_turns
          WHERE discord_turns.discord_message_id = scheduled_jobs.active_message_id
            AND discord_turns.completed_at IS NULL
        )
    `,
  });

  const markInterruptedJobs = SqlSchema.findAll({
    Request: Schema.DateTimeUtcFromString,
    Result: Schema.Struct({ id: Schema.Int }),
    execute: (updatedAt) => sql`
      UPDATE scheduled_jobs
      SET last_status = 'interrupted', last_error = 'interrupted_by_restart',
        active_message_id = NULL, updated_at = ${updatedAt}
      WHERE last_status = 'running' AND (
        active_message_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM discord_turns
          WHERE discord_turns.discord_message_id = scheduled_jobs.active_message_id
            AND discord_turns.completed_at IS NULL
        )
      )
      RETURNING id
    `,
  });

  const findDreamState = SqlSchema.findOne({
    Request: Schema.Void,
    Result: DreamState,
    execute: () => sql`SELECT * FROM dream_state WHERE id = 1`,
  });

  const seedDreamState = SqlSchema.void({
    Request: Schema.Struct({
      enabledAt: Schema.DateTimeUtcFromString,
      cutoff: Schema.DateTimeUtcFromString,
    }),
    execute: ({ enabledAt, cutoff }) => sql`
      INSERT OR IGNORE INTO dream_state (id, enabled_at, last_processed_rowid)
      VALUES (
        1,
        ${enabledAt},
        COALESCE(
          (SELECT MIN(rowid) - 1 FROM message_map WHERE created_at >= ${cutoff}),
          (SELECT COALESCE(MAX(rowid), 0) FROM message_map)
        )
      )
    `,
  });

  const writeDreamSchedule = SqlSchema.findOne({
    Request: Schema.Struct({
      scheduleExpr: Schema.NullOr(Schema.String),
      scheduleEnabled: Schema.NullOr(Schema.BooleanFromBit),
    }),
    Result: DreamState,
    execute: ({ scheduleExpr, scheduleEnabled }) => sql`
      UPDATE dream_state SET schedule_expr = ${scheduleExpr}, schedule_enabled = ${scheduleEnabled}
      WHERE id = 1
      RETURNING *
    `,
  });

  const writeOverdueAlertAt = SqlSchema.void({
    Request: Schema.DateTimeUtcFromString,
    execute: (at) => sql`UPDATE dream_state SET last_overdue_alert_at = ${at} WHERE id = 1`,
  });

  const insertDreamRun = SqlSchema.findOne({
    Request: Schema.Struct({
      startedAt: Schema.DateTimeUtcFromString,
      baseSha: Schema.String,
      batchStartRowid: Schema.Int,
      batchEndRowid: Schema.Int,
    }),
    Result: DreamRun,
    execute: (run) => sql`
      INSERT INTO dream_runs ${sql.insert({ ...run, status: "inferring" })}
      RETURNING *
    `,
  });

  const updateDreamRunApplying = SqlSchema.void({
    Request: Schema.Int,
    execute: (id) => sql`
      UPDATE dream_runs SET status = 'applying' WHERE id = ${id} AND status = 'inferring'
    `,
  });

  const updateDreamRunCompleted = SqlSchema.void({
    Request: Schema.Struct({
      id: Schema.Int,
      finishedAt: Schema.DateTimeUtcFromString,
      gitCommitSha: Schema.NullOr(Schema.String),
      summary: Schema.NullOr(Schema.String),
    }),
    execute: ({ id, finishedAt, gitCommitSha, summary }) => sql`
      UPDATE dream_runs
      SET status = 'completed', finished_at = ${finishedAt},
        git_commit_sha = ${gitCommitSha}, summary = ${summary}
      WHERE id = ${id}
    `,
  });

  const advanceDreamCursor = SqlSchema.void({
    Request: Schema.Int,
    execute: (rowid) => sql`
      UPDATE dream_state SET last_processed_rowid = MAX(last_processed_rowid, ${rowid})
      WHERE id = 1
    `,
  });

  const updateDreamRunFailed = SqlSchema.void({
    Request: Schema.Struct({
      id: Schema.Int,
      finishedAt: Schema.DateTimeUtcFromString,
      errorCode: Schema.String,
    }),
    execute: ({ id, finishedAt, errorCode }) => sql`
      UPDATE dream_runs SET status = 'failed', finished_at = ${finishedAt}, error_code = ${errorCode}
      WHERE id = ${id} AND status IN ('inferring', 'applying')
    `,
  });

  const findLastCompletedDreamRun = SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: DreamRun,
    execute: () => sql`
      SELECT * FROM dream_runs WHERE status = 'completed' ORDER BY id DESC LIMIT 1
    `,
  });

  const findActiveDreamRun = SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: DreamRun,
    execute: () => sql`
      SELECT * FROM dream_runs WHERE status IN ('inferring', 'applying') ORDER BY id DESC LIMIT 1
    `,
  });

  const findActiveDreamRuns = SqlSchema.findAll({
    Request: Schema.Void,
    Result: DreamRun,
    execute: () => sql`
      SELECT * FROM dream_runs WHERE status IN ('inferring', 'applying') ORDER BY id
    `,
  });

  const findLatestDreamRunId = SqlSchema.findOne({
    Request: Schema.Void,
    Result: Schema.Struct({ id: Schema.NullOr(Schema.Int) }),
    execute: () => sql`SELECT MAX(id) AS id FROM dream_runs`,
  });

  const findMessagesAfterRowid = SqlSchema.findAll({
    Request: Schema.Struct({ afterRowid: Schema.Int, limit: Limit }),
    Result: DreamMessage,
    execute: ({ afterRowid, limit }) => sql`
      SELECT rowid AS rowid, * FROM message_map
      WHERE rowid > ${afterRowid}
      ORDER BY rowid
      LIMIT ${limit}
    `,
  });

  const ping = Effect.fn("GatewayDb.ping")(
    () => sql`SELECT 1`.pipe(Effect.asVoid),
    toDbError("ping"),
  );

  const getChannelSession = Effect.fn("GatewayDb.getChannelSession")(
    (discordChannelId: string) => findChannelSession(discordChannelId),
    toDbError("getChannelSession"),
  );

  const upsertChannelSession = Effect.fn("GatewayDb.upsertChannelSession")(function* (
    session: NewChannelSession,
  ) {
    const createdAt = yield* DateTime.now;
    return yield* writeChannelSession({ ...session, catchupCursorMessageId: null, createdAt });
  }, toDbError("upsertChannelSession"));

  const setModelOverride = Effect.fn("GatewayDb.setModelOverride")(
    (discordChannelId: string, modelOverride: string | null) =>
      updateModelOverride({ discordChannelId, modelOverride }),
    toDbError("setModelOverride"),
  );

  const advanceCatchupCursor = Effect.fn("GatewayDb.advanceCatchupCursor")(
    (discordChannelId: string, messageId: string, isCurrent: () => boolean) =>
      Effect.gen(function* () {
        const encoded = yield* encodeCursorUpdate({ discordChannelId, messageId });
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            if (!isCurrent()) {
              return false;
            }
            yield* sql`
              UPDATE channel_sessions SET catchup_cursor_message_id = ${encoded.messageId}
              WHERE discord_channel_id = ${encoded.discordChannelId}
                AND (
                  catchup_cursor_message_id IS NULL
                  OR CAST(catchup_cursor_message_id AS INTEGER) < CAST(${encoded.messageId} AS INTEGER)
                )
            `;
            if (!isCurrent()) {
              return yield* new StaleCursorUpdate();
            }
            return true;
          }),
        );
      }).pipe(Effect.catchTag("StaleCursorUpdate", () => Effect.succeed(false))),
    toDbError("advanceCatchupCursor"),
  );

  const listChannelSessions = Effect.fn("GatewayDb.listChannelSessions")(
    () => findChannelSessions(),
    toDbError("listChannelSessions"),
  );

  const recordMessage = Effect.fn("GatewayDb.recordMessage")(
    (message: MessageRecord) => writeMessage(message),
    toDbError("recordMessage"),
  );

  const getMessageByDiscordId = Effect.fn("GatewayDb.getMessageByDiscordId")(
    (discordMessageId: string) => findMessage(discordMessageId),
    toDbError("getMessageByDiscordId"),
  );

  const countMessagesForEntry = Effect.fn("GatewayDb.countMessagesForEntry")(
    (sessionId: string, entryId: string) =>
      countEntryMessages({ sessionId, entryId }).pipe(Effect.map(({ count }) => count)),
    toDbError("countMessagesForEntry"),
  );

  const getRecentMessages = Effect.fn("GatewayDb.getRecentMessages")(
    (discordChannelId: string, limit: number) => findRecentMessages({ discordChannelId, limit }),
    toDbError("getRecentMessages"),
  );

  const searchHistory = Effect.fn("GatewayDb.searchHistory")(
    (query: string, options: SearchHistoryOptions = {}) => {
      if (query.trim() === "") {
        return Effect.succeed([]);
      }

      const request = {
        discordChannelId: options.discordChannelId ?? null,
        limit: options.limit ?? DEFAULT_SEARCH_LIMIT,
      };

      return matchMessages({ ...request, query }).pipe(
        Effect.catchTag("SqlError", (error) => {
          if (!isFtsSyntaxError(error)) {
            return Effect.fail(error);
          }
          return matchMessages({ ...request, query: toLiteralFtsQuery(query) });
        }),
      );
    },
    toDbError("searchHistory"),
  );

  const admitTurn = Effect.fn("GatewayDb.admitTurn")(function* (turn: NewDiscordTurn) {
    const createdAt = yield* DateTime.now;
    const row = { ...turn, replyMessageId: null, createdAt, completedAt: null };
    return Option.isSome(yield* insertTurn(row));
  }, toDbError("admitTurn"));

  const setTurnReply = Effect.fn("GatewayDb.setTurnReply")(
    (discordMessageId: string, replyMessageId: string) =>
      updateTurnReply({ discordMessageId, replyMessageId }),
    toDbError("setTurnReply"),
  );

  const completeTurn = Effect.fn("GatewayDb.completeTurn")(function* (
    discordMessageId: string,
    outcome: TurnSettlement,
  ) {
    const completedAt = yield* DateTime.now;
    const isCompleted = outcome === "completed";
    yield* sql.withTransaction(
      Effect.all(
        [
          updateTurnCompleted({ discordMessageId, completedAt }),
          settleJobByMessage({
            activeMessageId: discordMessageId,
            lastStatus: isCompleted ? "completed" : "failed",
            lastError: isCompleted ? null : outcome,
            updatedAt: completedAt,
          }),
        ],
        { discard: true },
      ),
    );
  }, toDbError("completeTurn"));

  const hasDiscordTurn = Effect.fn("GatewayDb.hasDiscordTurn")(
    (discordMessageId: string) => findTurn(discordMessageId).pipe(Effect.map(Option.isSome)),
    toDbError("hasDiscordTurn"),
  );

  const listUnfinishedTurns = Effect.fn("GatewayDb.listUnfinishedTurns")(
    () => findUnfinishedTurns(),
    toDbError("listUnfinishedTurns"),
  );

  const getUnfinishedTurn = Effect.fn("GatewayDb.getUnfinishedTurn")(
    (messageOrReplyId: string) => findUnfinishedTurn(messageOrReplyId),
    toDbError("getUnfinishedTurn"),
  );

  const enqueuePassiveNote = Effect.fn("GatewayDb.enqueuePassiveNote")(
    insertPassiveNote,
    toDbError("enqueuePassiveNote"),
  );

  const listPendingPassiveNotes = Effect.fn("GatewayDb.listPendingPassiveNotes")(
    (discordChannelId: string) => findPendingPassiveNotes({ discordChannelId, claimedBy: null }),
    toDbError("listPendingPassiveNotes"),
  );

  const settlePassiveNote = Effect.fn("GatewayDb.settlePassiveNote")(
    (discordChannelId: string, requestId: string) =>
      markPassiveNoteDelivered({ discordChannelId, requestId }),
    toDbError("settlePassiveNote"),
  );

  const claimPendingPassiveNotes = Effect.fn("GatewayDb.claimPendingPassiveNotes")(
    (discordChannelId: string, claimedBy: string) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const claim = { discordChannelId, claimedBy };
          const existing = yield* findPendingPassiveNotes(claim);
          if (existing.length > 0) {
            return existing;
          }
          yield* sql`
            UPDATE passive_notes SET claimed_by = ${claimedBy}
            WHERE discord_channel_id = ${discordChannelId}
              AND claimed_by IS NULL
              AND content IS NOT NULL
          `;
          return yield* findPendingPassiveNotes(claim);
        }),
      ),
    toDbError("claimPendingPassiveNotes"),
  );

  const settleClaimedPassiveNotes = Effect.fn("GatewayDb.settleClaimedPassiveNotes")(
    (discordChannelId: string, claimedBy: string) =>
      sql`
        UPDATE passive_notes SET content = NULL, claimed_by = NULL
        WHERE discord_channel_id = ${discordChannelId} AND claimed_by = ${claimedBy}
          AND content IS NOT NULL
      `.pipe(Effect.asVoid),
    toDbError("settleClaimedPassiveNotes"),
  );

  const releaseClaimedPassiveNotes = Effect.fn("GatewayDb.releaseClaimedPassiveNotes")(
    (discordChannelId: string, claimedBy: string) =>
      sql`
        UPDATE passive_notes SET claimed_by = NULL
        WHERE discord_channel_id = ${discordChannelId} AND claimed_by = ${claimedBy}
          AND content IS NOT NULL
      `.pipe(Effect.asVoid),
    toDbError("releaseClaimedPassiveNotes"),
  );

  const findChannelBySession = Effect.fn("GatewayDb.findChannelBySession")(
    (sessionId: string) => findChannelSessionBySession(sessionId),
    toDbError("findChannelBySession"),
  );

  const listScheduledJobs = Effect.fn("GatewayDb.listScheduledJobs")(
    (channelId?: string) => findScheduledJobs(channelId ?? null),
    toDbError("listScheduledJobs"),
  );

  const getScheduledJob = Effect.fn("GatewayDb.getScheduledJob")(
    (id: number, channelId?: string) => findScheduledJob({ id, channelId: channelId ?? null }),
    toDbError("getScheduledJob"),
  );

  const getScheduledJobByMessage = Effect.fn("GatewayDb.getScheduledJobByMessage")(
    (activeMessageId: string) => findScheduledJobByMessage(activeMessageId),
    toDbError("getScheduledJobByMessage"),
  );

  const listDueScheduledJobs = Effect.fn("GatewayDb.listDueScheduledJobs")(
    (now: DateTime.Utc) => findDueScheduledJobs(now),
    toDbError("listDueScheduledJobs"),
  );

  const createScheduledJob = Effect.fn("GatewayDb.createScheduledJob")(function* (
    job: NewScheduledJob,
  ) {
    const now = yield* DateTime.now;
    return yield* insertScheduledJob({
      ...job,
      enabled: true,
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      activeMessageId: null,
      createdAt: now,
      updatedAt: now,
    });
  }, toDbError("createScheduledJob"));

  const pauseScheduledJob = Effect.fn("GatewayDb.pauseScheduledJob")(function* (
    id: number,
    channelId?: string,
  ) {
    const updatedAt = yield* DateTime.now;
    return yield* writeScheduledJobPaused({ id, channelId: channelId ?? null, updatedAt });
  }, toDbError("pauseScheduledJob"));

  const resumeScheduledJob = Effect.fn("GatewayDb.resumeScheduledJob")(function* (
    id: number,
    nextRunAt: DateTime.Utc,
    channelId?: string,
  ) {
    const updatedAt = yield* DateTime.now;
    return yield* writeScheduledJobResumed({
      id,
      channelId: channelId ?? null,
      nextRunAt,
      updatedAt,
    });
  }, toDbError("resumeScheduledJob"));

  const deleteScheduledJob = Effect.fn("GatewayDb.deleteScheduledJob")(
    (id: number, channelId?: string) =>
      removeScheduledJob({ id, channelId: channelId ?? null }).pipe(Effect.map(Option.isSome)),
    toDbError("deleteScheduledJob"),
  );

  const claimScheduledJob = Effect.fn("GatewayDb.claimScheduledJob")(
    (
      id: number,
      expectedNextRunAt: DateTime.Utc,
      now: DateTime.Utc,
      nextRunAt: DateTime.Utc | null,
    ) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const claim = { id, expectedNextRunAt, now, nextRunAt };
          const overlapped = yield* advanceOverlappedJob(claim);
          if (Option.isSome(overlapped)) {
            return ScheduledClaim.Overlapped({ job: overlapped.value });
          }
          const claimed = yield* claimDueJob(claim);
          if (Option.isSome(claimed)) {
            return ScheduledClaim.Claimed({ job: claimed.value });
          }
          return ScheduledClaim.Stale();
        }),
      ),
    toDbError("claimScheduledJob"),
  );

  const claimManualScheduledJob = Effect.fn("GatewayDb.claimManualScheduledJob")(
    (id: number, now: DateTime.Utc, channelId?: string) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const scope = channelId ?? null;
          const claimed = yield* claimManualJob({ id, channelId: scope, now });
          if (Option.isSome(claimed)) {
            return ManualClaim.Claimed({ job: claimed.value });
          }
          const existing = yield* findScheduledJob({ id, channelId: scope });
          return Option.isSome(existing) ? ManualClaim.Running() : ManualClaim.Missing();
        }),
      ),
    toDbError("claimManualScheduledJob"),
  );

  const setScheduledJobActiveMessage = Effect.fn("GatewayDb.setScheduledJobActiveMessage")(
    function* (id: number, activeMessageId: string) {
      const updatedAt = yield* DateTime.now;
      yield* writeJobActiveMessage({ id, activeMessageId, updatedAt });
    },
    toDbError("setScheduledJobActiveMessage"),
  );

  const setScheduledJobStatus = Effect.fn("GatewayDb.setScheduledJobStatus")(function* (
    id: number,
    expectedActiveMessageId: string | null,
    lastStatus: ScheduledJobStatus,
    lastError: string | null,
  ) {
    const updatedAt = yield* DateTime.now;
    yield* writeJobStatus({ id, expectedActiveMessageId, lastStatus, lastError, updatedAt });
  }, toDbError("setScheduledJobStatus"));

  const reconcileInterruptedScheduledJobs = Effect.fn(
    "GatewayDb.reconcileInterruptedScheduledJobs",
  )(function* () {
    const updatedAt = yield* DateTime.now;
    const rows = yield* markInterruptedJobs(updatedAt);
    return rows.length;
  }, toDbError("reconcileInterruptedScheduledJobs"));

  const getDreamState = Effect.fn("GatewayDb.getDreamState")(function* () {
    const now = yield* DateTime.now;
    const cutoff = DateTime.subtractDuration(now, DREAM_SEED_WINDOW);
    yield* seedDreamState({ enabledAt: now, cutoff });
    return yield* findDreamState();
  }, toDbError("getDreamState"));

  const updateDreamSchedule = Effect.fn("GatewayDb.updateDreamSchedule")(function* (
    schedule: DreamSchedule,
  ) {
    yield* getDreamState();
    return yield* writeDreamSchedule(schedule);
  }, toDbError("updateDreamSchedule"));

  const setDreamOverdueAlertAt = Effect.fn("GatewayDb.setDreamOverdueAlertAt")(
    (at: DateTime.Utc) => writeOverdueAlertAt(at),
    toDbError("setDreamOverdueAlertAt"),
  );

  const startDreamRun = Effect.fn("GatewayDb.startDreamRun")(function* (run: NewDreamRun) {
    const startedAt = yield* DateTime.now;
    return yield* insertDreamRun({ ...run, startedAt });
  }, toDbError("startDreamRun"));

  const markDreamRunApplying = Effect.fn("GatewayDb.markDreamRunApplying")(
    (runId: number) => updateDreamRunApplying(runId),
    toDbError("markDreamRunApplying"),
  );

  const completeDreamRunAndAdvanceCursor = Effect.fn("GatewayDb.completeDreamRunAndAdvanceCursor")(
    function* (runId: number, completed: CompletedDreamRun) {
      const finishedAt = yield* DateTime.now;
      yield* sql.withTransaction(
        Effect.all(
          [
            updateDreamRunCompleted({
              id: runId,
              finishedAt,
              gitCommitSha: completed.gitCommitSha,
              summary: completed.summary,
            }),
            advanceDreamCursor(completed.batchEndRowid),
          ],
          { discard: true },
        ),
      );
    },
    toDbError("completeDreamRunAndAdvanceCursor"),
  );

  const failDreamRun = Effect.fn("GatewayDb.failDreamRun")(function* (
    runId: number,
    errorCode: string,
  ) {
    const finishedAt = yield* DateTime.now;
    yield* updateDreamRunFailed({ id: runId, finishedAt, errorCode });
  }, toDbError("failDreamRun"));

  const getLastCompletedDreamRun = Effect.fn("GatewayDb.getLastCompletedDreamRun")(
    () => findLastCompletedDreamRun(),
    toDbError("getLastCompletedDreamRun"),
  );

  const getActiveDreamRun = Effect.fn("GatewayDb.getActiveDreamRun")(
    () => findActiveDreamRun(),
    toDbError("getActiveDreamRun"),
  );

  const listActiveDreamRuns = Effect.fn("GatewayDb.listActiveDreamRuns")(
    () => findActiveDreamRuns(),
    toDbError("listActiveDreamRuns"),
  );

  const getLatestDreamRunId = Effect.fn("GatewayDb.getLatestDreamRunId")(
    () => findLatestDreamRunId().pipe(Effect.map(({ id }) => Option.fromNullOr(id))),
    toDbError("getLatestDreamRunId"),
  );

  const listMessagesAfterRowid = Effect.fn("GatewayDb.listMessagesAfterRowid")(
    (afterRowid: number, limit: number) => findMessagesAfterRowid({ afterRowid, limit }),
    toDbError("listMessagesAfterRowid"),
  );

  return {
    ping,
    getWorkspace,
    reserveWorkspace,
    getChannelSession,
    upsertChannelSession,
    setModelOverride,
    advanceCatchupCursor,
    listChannelSessions,
    recordMessage,
    getMessageByDiscordId,
    countMessagesForEntry,
    getRecentMessages,
    searchHistory,
    admitTurn,
    setTurnReply,
    completeTurn,
    hasDiscordTurn,
    listUnfinishedTurns,
    getUnfinishedTurn,
    enqueuePassiveNote,
    listPendingPassiveNotes,
    settlePassiveNote,
    claimPendingPassiveNotes,
    settleClaimedPassiveNotes,
    releaseClaimedPassiveNotes,
    findChannelBySession,
    listScheduledJobs,
    getScheduledJob,
    getScheduledJobByMessage,
    listDueScheduledJobs,
    createScheduledJob,
    pauseScheduledJob,
    resumeScheduledJob,
    deleteScheduledJob,
    claimScheduledJob,
    claimManualScheduledJob,
    setScheduledJobActiveMessage,
    setScheduledJobStatus,
    reconcileInterruptedScheduledJobs,
    getDreamState,
    updateDreamSchedule,
    setDreamOverdueAlertAt,
    startDreamRun,
    markDreamRunApplying,
    completeDreamRunAndAdvanceCursor,
    failDreamRun,
    getLastCompletedDreamRun,
    getActiveDreamRun,
    listActiveDreamRuns,
    getLatestDreamRunId,
    listMessagesAfterRowid,
  };
});

const configureDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA synchronous = FULL`;
  yield* sql`PRAGMA fullfsync = ON`;
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* runGatewayMigrations;
});

export const gatewaySqlLayer = (filename: string) =>
  Layer.effectDiscard(configureDatabase).pipe(
    Layer.provideMerge(
      SqliteClient.layer({
        filename,
        transformQueryNames: Str.camelToSnake,
        transformResultNames: Str.snakeToCamel,
      }),
    ),
    Layer.catch((error) =>
      Layer.effectContext(
        Effect.fail(
          new DbError({
            operation: "init",
            message: `Could not initialize ${filename}: ${error.message}`,
            cause: error,
          }),
        ),
      ),
    ),
  );

export class GatewayDb extends Context.Service<
  GatewayDb,
  {
    readonly ping: () => Effect.Effect<void, DbError>;
    readonly getWorkspace: (id: string) => Effect.Effect<Option.Option<string>, DbError>;
    readonly reserveWorkspace: (
      id: string,
      directory: string,
      create: Effect.Effect<void, PlatformError.PlatformError>,
    ) => Effect.Effect<boolean, DbError | PlatformError.PlatformError>;
    readonly getChannelSession: (
      discordChannelId: string,
    ) => Effect.Effect<Option.Option<ChannelSession>, DbError>;
    readonly upsertChannelSession: (
      session: NewChannelSession,
    ) => Effect.Effect<ChannelSession, DbError>;
    readonly setModelOverride: (
      discordChannelId: string,
      modelOverride: string | null,
    ) => Effect.Effect<Option.Option<ChannelSession>, DbError>;
    readonly advanceCatchupCursor: (
      discordChannelId: string,
      messageId: string,
      isCurrent: () => boolean,
    ) => Effect.Effect<boolean, DbError>;
    readonly listChannelSessions: () => Effect.Effect<ReadonlyArray<ChannelSession>, DbError>;
    readonly recordMessage: (message: MessageRecord) => Effect.Effect<void, DbError>;
    readonly getMessageByDiscordId: (
      discordMessageId: string,
    ) => Effect.Effect<Option.Option<MessageRecord>, DbError>;
    readonly countMessagesForEntry: (
      sessionId: string,
      entryId: string,
    ) => Effect.Effect<number, DbError>;
    readonly getRecentMessages: (
      discordChannelId: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<MessageRecord>, DbError>;
    readonly searchHistory: (
      query: string,
      options?: SearchHistoryOptions,
    ) => Effect.Effect<ReadonlyArray<MessageRecord>, DbError>;
    readonly admitTurn: (turn: NewDiscordTurn) => Effect.Effect<boolean, DbError>;
    readonly setTurnReply: (
      discordMessageId: string,
      replyMessageId: string,
    ) => Effect.Effect<void, DbError>;
    readonly completeTurn: (
      discordMessageId: string,
      outcome: TurnSettlement,
    ) => Effect.Effect<void, DbError>;
    readonly hasDiscordTurn: (discordMessageId: string) => Effect.Effect<boolean, DbError>;
    readonly listUnfinishedTurns: () => Effect.Effect<ReadonlyArray<DiscordTurn>, DbError>;
    readonly getUnfinishedTurn: (
      messageOrReplyId: string,
    ) => Effect.Effect<Option.Option<DiscordTurn>, DbError>;
    readonly enqueuePassiveNote: (note: PassiveNote) => Effect.Effect<void, DbError>;
    readonly listPendingPassiveNotes: (
      discordChannelId: string,
    ) => Effect.Effect<ReadonlyArray<PassiveNote>, DbError>;
    readonly settlePassiveNote: (
      discordChannelId: string,
      requestId: string,
    ) => Effect.Effect<void, DbError>;
    readonly claimPendingPassiveNotes: (
      discordChannelId: string,
      claimedBy: string,
    ) => Effect.Effect<ReadonlyArray<PassiveNote>, DbError>;
    readonly settleClaimedPassiveNotes: (
      discordChannelId: string,
      claimedBy: string,
    ) => Effect.Effect<void, DbError>;
    readonly releaseClaimedPassiveNotes: (
      discordChannelId: string,
      claimedBy: string,
    ) => Effect.Effect<void, DbError>;
    readonly findChannelBySession: (
      sessionId: string,
    ) => Effect.Effect<Option.Option<ChannelSession>, DbError>;
    readonly listScheduledJobs: (
      channelId?: string,
    ) => Effect.Effect<ReadonlyArray<ScheduledJob>, DbError>;
    readonly getScheduledJob: (
      id: number,
      channelId?: string,
    ) => Effect.Effect<Option.Option<ScheduledJob>, DbError>;
    readonly getScheduledJobByMessage: (
      activeMessageId: string,
    ) => Effect.Effect<Option.Option<ScheduledJob>, DbError>;
    readonly listDueScheduledJobs: (
      now: DateTime.Utc,
    ) => Effect.Effect<ReadonlyArray<ScheduledJob>, DbError>;
    readonly createScheduledJob: (job: NewScheduledJob) => Effect.Effect<ScheduledJob, DbError>;
    readonly pauseScheduledJob: (
      id: number,
      channelId?: string,
    ) => Effect.Effect<Option.Option<ScheduledJob>, DbError>;
    readonly resumeScheduledJob: (
      id: number,
      nextRunAt: DateTime.Utc,
      channelId?: string,
    ) => Effect.Effect<Option.Option<ScheduledJob>, DbError>;
    readonly deleteScheduledJob: (
      id: number,
      channelId?: string,
    ) => Effect.Effect<boolean, DbError>;
    readonly claimScheduledJob: (
      id: number,
      expectedNextRunAt: DateTime.Utc,
      now: DateTime.Utc,
      nextRunAt: DateTime.Utc | null,
    ) => Effect.Effect<ScheduledClaim, DbError>;
    readonly claimManualScheduledJob: (
      id: number,
      now: DateTime.Utc,
      channelId?: string,
    ) => Effect.Effect<ManualClaim, DbError>;
    readonly setScheduledJobActiveMessage: (
      id: number,
      activeMessageId: string,
    ) => Effect.Effect<void, DbError>;
    readonly setScheduledJobStatus: (
      id: number,
      expectedActiveMessageId: string | null,
      lastStatus: ScheduledJobStatus,
      lastError: string | null,
    ) => Effect.Effect<void, DbError>;
    readonly reconcileInterruptedScheduledJobs: () => Effect.Effect<number, DbError>;
    readonly getDreamState: () => Effect.Effect<DreamState, DbError>;
    readonly updateDreamSchedule: (schedule: DreamSchedule) => Effect.Effect<DreamState, DbError>;
    readonly setDreamOverdueAlertAt: (at: DateTime.Utc) => Effect.Effect<void, DbError>;
    readonly startDreamRun: (run: NewDreamRun) => Effect.Effect<DreamRun, DbError>;
    readonly markDreamRunApplying: (runId: number) => Effect.Effect<void, DbError>;
    readonly completeDreamRunAndAdvanceCursor: (
      runId: number,
      completed: CompletedDreamRun,
    ) => Effect.Effect<void, DbError>;
    readonly failDreamRun: (runId: number, errorCode: string) => Effect.Effect<void, DbError>;
    readonly getLastCompletedDreamRun: () => Effect.Effect<Option.Option<DreamRun>, DbError>;
    readonly getActiveDreamRun: () => Effect.Effect<Option.Option<DreamRun>, DbError>;
    readonly listActiveDreamRuns: () => Effect.Effect<ReadonlyArray<DreamRun>, DbError>;
    readonly getLatestDreamRunId: () => Effect.Effect<Option.Option<number>, DbError>;
    readonly listMessagesAfterRowid: (
      afterRowid: number,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<DreamMessage>, DbError>;
  }
>()("@beansie/server/storage/GatewayDb") {
  static readonly layerSql = Layer.effect(GatewayDb, makeGatewayDb);

  static readonly layerFile = (filename: string) =>
    GatewayDb.layerSql.pipe(Layer.provide(gatewaySqlLayer(filename)));

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const { dataDir } = yield* AppConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      yield* fs.makeDirectory(dataDir, { recursive: true });
      return GatewayDb.layerFile(path.join(dataDir, "gateway.db"));
    }).pipe(toDbError("createDataDir")),
  );
}
