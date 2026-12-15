import { NodeServices } from "@effect/platform-node";
import { ConfigProvider, DateTime, Effect, FileSystem, Layer, Option, Path } from "effect";
import { SqlClient } from "effect/sql";
import { describe, expect, it } from "vitest";

import { AppConfig } from "../config.ts";
import { GatewayDb, gatewaySqlLayer } from "./gateway-db.ts";
import type { MessageRecord } from "./message-record.ts";

const GENERAL = "100000000000000001";
const OPS = "100000000000000002";
const THREAD = "100000000000000003";

const channelSession = {
  discordChannelId: GENERAL,
  sessionId: "session-1",
  parentChannelId: null,
  parentSessionId: null,
  forkEntryId: null,
  sourceChannelId: null,
  kind: "channel",
  modelOverride: null,
} as const;

const message = (
  discordMessageId: string,
  contentText: string,
  overrides: Partial<MessageRecord> = {},
): MessageRecord => ({
  discordMessageId,
  discordChannelId: GENERAL,
  sessionId: "session-1",
  entryId: `entry-${discordMessageId}`,
  role: "user",
  contentText,
  createdAt: DateTime.makeUnsafe("2026-12-06T12:00:00.000Z"),
  ...overrides,
});

const at = (time: string) => ({ createdAt: DateTime.makeUnsafe(`2026-12-06T${time}Z`) });

const openWithSql = (filename: string) =>
  GatewayDb.layerSql.pipe(Layer.provideMerge(gatewaySqlLayer(filename)));

const runInMemory = <A, E>(effect: Effect.Effect<A, E, GatewayDb | SqlClient.SqlClient>) =>
  Effect.runPromise(Effect.provide(effect, openWithSql(":memory:")));

describe("GatewayDb", () => {
  it("keeps data across reopens with durable pragmas and migrations applied once", async () => {
    const note = { discordChannelId: THREAD, requestId: "start:1", content: "Started thread 1" };
    const reopen = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const configuredLayer = GatewayDb.layer.pipe(
        Layer.provide(AppConfig.layerFrom(baseDir, "config.yaml")),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ DATA_DIR: "./data" }))),
      );

      yield* GatewayDb.use((db) =>
        db.upsertChannelSession(channelSession).pipe(Effect.andThen(db.enqueuePassiveNote(note))),
      ).pipe(Effect.provide(configuredLayer));

      return yield* Effect.gen(function* () {
        const db = yield* GatewayDb;
        const sql = yield* SqlClient.SqlClient;
        return {
          session: Option.getOrThrow(yield* db.getChannelSession(GENERAL)),
          notes: yield* db.listPendingPassiveNotes(THREAD),
          journalMode: yield* sql`PRAGMA journal_mode`,
          synchronous: yield* sql`PRAGMA synchronous`,
          foreignKeys: yield* sql`PRAGMA foreign_keys`,
          migrations: yield* sql`SELECT migration_id FROM effect_sql_migrations`,
        };
      }).pipe(Effect.provide(openWithSql(path.join(baseDir, "data", "gateway.db"))));
    });

    const result = await Effect.runPromise(
      reopen.pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    expect(result).toMatchObject({
      session: channelSession,
      notes: [note],
      journalMode: [{ journalMode: "wal" }],
      synchronous: [{ synchronous: 2 }],
      foreignKeys: [{ foreignKeys: 1 }],
      migrations: [
        { migrationId: 1 },
        { migrationId: 2 },
        { migrationId: 3 },
        { migrationId: 4 },
        { migrationId: 5 },
        { migrationId: 6 },
        { migrationId: 7 },
        { migrationId: 8 },
        { migrationId: 9 },
      ],
    });
  });

  it("binds, rebinds, and lists channel sessions with fork lineage", async () => {
    await runInMemory(
      Effect.gen(function* () {
        const db = yield* GatewayDb;
        const fork = {
          ...channelSession,
          discordChannelId: THREAD,
          sessionId: "session-2",
          parentChannelId: GENERAL,
          parentSessionId: "session-1",
          forkEntryId: "entry-9",
          sourceChannelId: GENERAL,
          kind: "fork",
        } as const;

        const original = yield* db.upsertChannelSession(channelSession);
        expect(yield* db.advanceCatchupCursor(GENERAL, "200000000000000010", () => true)).toBe(
          true,
        );
        let checks = 0;
        expect(
          yield* db.advanceCatchupCursor(GENERAL, "200000000000000020", () => checks++ === 0),
        ).toBe(false);
        expect(checks).toBe(2);
        yield* db.upsertChannelSession(fork);
        const overridden = yield* db.setModelOverride(THREAD, "openai/gpt-6.2-sol");
        const rebound = yield* db.upsertChannelSession({
          ...channelSession,
          sessionId: "session-3",
        });

        expect(Option.getOrThrow(overridden)).toMatchObject({
          ...fork,
          modelOverride: "openai/gpt-6.2-sol",
        });
        expect(rebound).toEqual({
          ...original,
          sessionId: "session-3",
          catchupCursorMessageId: "200000000000000010",
        });
        expect(yield* db.listChannelSessions()).toEqual([rebound, Option.getOrThrow(overridden)]);
        expect(yield* db.setModelOverride(OPS, "openai/gpt-6.2-sol")).toEqual(Option.none());
      }),
    );
  });

  it("returns the latest messages in a channel, oldest first", async () => {
    await runInMemory(
      Effect.gen(function* () {
        const db = yield* GatewayDb;
        const first = message("200000000000000001", "first", at("10:00:00"));
        const second = message("200000000000000002", "second", at("11:00:00"));
        const third = message("200000000000000003", "third", at("12:00:00"));
        const elsewhere = message("200000000000000004", "elsewhere", {
          ...at("13:00:00"),
          discordChannelId: OPS,
        });
        yield* Effect.forEach([third, first, elsewhere, second], db.recordMessage);

        expect(yield* db.getRecentMessages(GENERAL, 2)).toEqual([second, third]);
        expect(yield* db.getMessageByDiscordId(first.discordMessageId)).toEqual(Option.some(first));
      }),
    );
  });

  it("keeps full-text search in sync with edits and deletes, across or within channels", async () => {
    await runInMemory(
      Effect.gen(function* () {
        const db = yield* GatewayDb;
        const sql = yield* SqlClient.SqlClient;
        const general = message("200000000000000001", "deploy the oauth-refresh fix");
        const ops = message("200000000000000002", "deploy finished, don't restart", {
          discordChannelId: OPS,
        });
        yield* Effect.forEach([general, ops], db.recordMessage);

        const searchIds = (...args: Parameters<typeof db.searchHistory>) =>
          db
            .searchHistory(...args)
            .pipe(Effect.map((found) => found.map((m) => m.discordMessageId).toSorted()));

        expect(yield* searchIds("deploy")).toEqual([
          general.discordMessageId,
          ops.discordMessageId,
        ]);
        expect(yield* searchIds("deploy", { limit: 1 })).toHaveLength(1);
        expect(yield* searchIds("deploy", { discordChannelId: OPS })).toEqual([
          ops.discordMessageId,
        ]);
        expect(yield* searchIds("fini* NOT oauth")).toEqual([ops.discordMessageId]);

        expect(yield* searchIds("oauth-refresh")).toEqual([general.discordMessageId]);
        expect(yield* searchIds("don't restart")).toEqual([ops.discordMessageId]);
        expect(yield* searchIds("*deploy*")).toEqual([
          general.discordMessageId,
          ops.discordMessageId,
        ]);

        yield* db.recordMessage({ ...general, contentText: "rollback instead" });
        expect(yield* searchIds("oauth")).toEqual([]);
        expect(yield* searchIds("rollback")).toEqual([general.discordMessageId]);

        yield* sql`DELETE FROM message_map WHERE discord_message_id = ${ops.discordMessageId}`;
        expect(yield* searchIds("finished")).toEqual([]);
        expect(yield* sql`SELECT count(*) AS count FROM message_fts`).toEqual([{ count: 1 }]);
      }),
    );
  });
});
