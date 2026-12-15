import { SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

const createSessionsAndMessages = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE channel_sessions (
      discord_channel_id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      parent_channel_id TEXT,
      parent_session_id TEXT,
      fork_entry_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('channel', 'fork', 'fresh', 'scheduled', 't3_code')),
      model_override TEXT,
      default_project_path TEXT,
      created_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE message_map (
      discord_message_id TEXT PRIMARY KEY NOT NULL
        CHECK (CAST(CAST(discord_message_id AS INTEGER) AS TEXT) = discord_message_id),
      discord_channel_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content_text TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX message_map_channel_created_at ON message_map (discord_channel_id, created_at)
  `;

  yield* sql`CREATE VIRTUAL TABLE message_fts USING fts5(content_text)`;
  yield* sql`
    CREATE TRIGGER message_map_fts_insert AFTER INSERT ON message_map BEGIN
      INSERT INTO message_fts (rowid, content_text)
      VALUES (CAST(new.discord_message_id AS INTEGER), new.content_text);
    END
  `;
  yield* sql`
    CREATE TRIGGER message_map_fts_update AFTER UPDATE ON message_map BEGIN
      UPDATE message_fts
      SET rowid = CAST(new.discord_message_id AS INTEGER), content_text = new.content_text
      WHERE rowid = CAST(old.discord_message_id AS INTEGER);
    END
  `;
  yield* sql`
    CREATE TRIGGER message_map_fts_delete AFTER DELETE ON message_map BEGIN
      DELETE FROM message_fts WHERE rowid = CAST(old.discord_message_id AS INTEGER);
    END
  `;
});

const createDiscordTurns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE discord_turns (
      discord_message_id TEXT PRIMARY KEY NOT NULL,
      discord_channel_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      reply_message_id TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX discord_turns_unfinished ON discord_turns (created_at) WHERE completed_at IS NULL
  `;
});

const addCatchupCursor = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE channel_sessions ADD COLUMN catchup_cursor_message_id TEXT`;
  yield* sql`
    UPDATE channel_sessions SET catchup_cursor_message_id = (
      SELECT CAST(MAX(CAST(message_map.discord_message_id AS INTEGER)) AS TEXT)
      FROM message_map
      WHERE message_map.discord_channel_id = channel_sessions.discord_channel_id
        AND message_map.session_id = channel_sessions.session_id
        AND message_map.role = 'user'
    )
  `;
});

const addSourceChannelId = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE channel_sessions ADD COLUMN source_channel_id TEXT`;
  yield* sql`
    UPDATE channel_sessions SET source_channel_id = COALESCE(
      (
        SELECT message_map.discord_channel_id FROM message_map
        WHERE message_map.session_id = channel_sessions.parent_session_id
          AND message_map.entry_id = channel_sessions.fork_entry_id
        LIMIT 1
      ),
      channel_sessions.parent_channel_id
    )
    WHERE kind = 'fork'
  `;
});

const createDreamRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE dream_state (
      id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
      enabled_at TEXT NOT NULL,
      last_processed_rowid INTEGER NOT NULL,
      last_overdue_alert_at TEXT,
      schedule_expr TEXT,
      schedule_enabled INTEGER CHECK (schedule_enabled IN (0, 1))
    )
  `;
  yield* sql`
    CREATE TABLE dream_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      base_sha TEXT,
      batch_start_rowid INTEGER NOT NULL,
      batch_end_rowid INTEGER NOT NULL,
      git_commit_sha TEXT,
      summary TEXT,
      status TEXT NOT NULL CHECK (status IN ('inferring', 'applying', 'completed', 'failed')),
      error_code TEXT
    )
  `;
  yield* sql`
    CREATE INDEX dream_runs_active ON dream_runs (status)
    WHERE status IN ('inferring', 'applying')
  `;
});

const createScheduledJobs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE scheduled_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      discord_channel_id TEXT NOT NULL,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('cron', 'once')),
      cron_expr TEXT,
      run_at TEXT,
      thread_mode TEXT NOT NULL DEFAULT 'new_thread' CHECK (thread_mode IN ('new_thread', 'channel')),
      model_override TEXT,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      next_run_at TEXT,
      last_run_at TEXT,
      last_status TEXT CHECK (last_status IN ('running', 'completed', 'failed', 'interrupted')),
      last_error TEXT,
      active_message_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX scheduled_jobs_due ON scheduled_jobs (next_run_at) WHERE enabled = 1
  `;
  yield* sql`
    CREATE INDEX scheduled_jobs_active_message ON scheduled_jobs (active_message_id)
    WHERE active_message_id IS NOT NULL
  `;
});

const createPassiveNotes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE passive_notes (
      id INTEGER PRIMARY KEY,
      discord_channel_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      content TEXT,
      claimed_by TEXT,
      UNIQUE (discord_channel_id, request_id)
    )
  `;
  yield* sql`
    CREATE INDEX passive_notes_pending ON passive_notes (discord_channel_id, claimed_by, id)
    WHERE content IS NOT NULL
  `;
});

const dropDefaultProjectPath = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE channel_sessions DROP COLUMN default_project_path`;
});

const createChannelWorkspaces = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE channel_workspaces (
      discord_channel_id TEXT PRIMARY KEY NOT NULL,
      directory TEXT UNIQUE NOT NULL
    )
  `;
});

export const runGatewayMigrations = SqliteMigrator.run({
  loader: SqliteMigrator.fromRecord({
    "0001_create_sessions_and_messages": createSessionsAndMessages,
    "0002_create_discord_turns": createDiscordTurns,
    "0003_add_catchup_cursor": addCatchupCursor,
    "0004_add_source_channel_id": addSourceChannelId,
    "0005_create_dream_runs": createDreamRuns,
    "0006_create_scheduled_jobs": createScheduledJobs,
    "0007_create_passive_notes": createPassiveNotes,
    "0008_drop_default_project_path": dropDefaultProjectPath,
    "0009_create_channel_workspaces": createChannelWorkspaces,
  }),
});
