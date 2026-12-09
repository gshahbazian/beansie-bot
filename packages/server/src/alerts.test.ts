import { setTimeout as delay } from "node:timers/promises";
import { ConfigProvider, Deferred, Effect, FileSystem, Layer } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";

import { AlertsService } from "./alerts.ts";
import { AppConfig } from "./config.ts";
import { runScoped } from "./discord/testing.ts";
import { GatewayDb } from "./storage/gateway-db.ts";
import type { AlertSender } from "./alerts.ts";

const ALERTS = "100000000000000020";
const CHANNEL = "100000000000000021";
const LAST_CONNECTED = Date.parse("2026-12-01T09:00:00Z");

const waitFor = <A>(read: Effect.Effect<A>, isReady: (value: A) => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 500; attempt++) {
      const value = yield* read;
      if (isReady(value)) {
        return value;
      }
      yield* Effect.promise(() => delay(10));
    }
    return yield* Effect.die("Timed out waiting for a condition");
  });

const setupAlerts = Effect.fnUntraced(function* (alertsChannelId: string | null) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  const discord =
    alertsChannelId === null ? "" : `discord:\n  alertsChannelId: "${alertsChannelId}"\n`;
  yield* fs.writeFileString(`${baseDir}/config.yaml`, `dataDir: ./data\n${discord}`);
  yield* fs.makeDirectory(`${baseDir}/data`);

  const posts: Array<{ channelId: string; content: string }> = [];
  const send: AlertSender = (channelId, { content }) =>
    Effect.sync(() => posts.push({ channelId, content }));
  const layer = AlertsService.layer.pipe(
    Layer.provideMerge(GatewayDb.layer),
    Layer.provide(AppConfig.layerFrom(baseDir, "config.yaml")),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
  );
  const watermark = `${baseDir}/data/last-connected`;
  return { fs, layer, posts, send, watermark };
});

describe("AlertsService", () => {
  it("reports downtime before recovery and only posts reconnects of a minute or more", async () => {
    const program = Effect.gen(function* () {
      const { fs, layer, posts, send, watermark } = yield* setupAlerts(ALERTS);
      yield* fs.writeFileString(watermark, new Date(LAST_CONNECTED).toISOString());

      yield* Effect.gen(function* () {
        const alerts = yield* AlertsService;
        const db = yield* GatewayDb;
        yield* Effect.forEach(["100000000000000031", "100000000000000032"], (id) =>
          db.admitTurn({ discordMessageId: id, discordChannelId: CHANNEL, sessionId: "1" }),
        );
        const startedAt = LAST_CONNECTED + (3 * 60 + 5) * 60_000;
        yield* TestClock.setTime(startedAt);

        const delivered = yield* Deferred.make<void>();
        const slowSend: AlertSender = (channelId, payload) =>
          Deferred.await(delivered).pipe(Effect.andThen(send(channelId, payload)));
        yield* alerts.connected(slowSend);
        expect(posts).toEqual([]);
        yield* Deferred.succeed(delivered, undefined);

        yield* waitFor(
          Effect.sync(() => posts.length),
          (count) => count === 1,
        );
        expect(posts).toEqual([
          {
            channelId: ALERTS,
            content: "🟢 beansie-bot started (down 3h 5m, recovering 2 unfinished turns).",
          },
        ]);
        yield* waitFor(
          fs.readFileString(watermark).pipe(Effect.orDie),
          (saved) => Date.parse(saved) === startedAt,
        );

        yield* alerts.reconnecting;
        yield* TestClock.adjust("30 seconds");
        yield* alerts.reconnected(send);

        yield* alerts.reconnecting;
        yield* TestClock.adjust("30 seconds");
        yield* alerts.reconnecting;
        yield* TestClock.adjust("45 seconds");
        yield* alerts.reconnected(send);

        yield* waitFor(
          Effect.sync(() => posts.length),
          (count) => count === 2,
        );
        expect(posts[1]).toEqual({
          channelId: ALERTS,
          content: "🔄 Discord reconnected (was down 1m 15s).",
        });
      }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()));
    });

    await runScoped(program);
  });

  it("only logs notices when no alerts channel is configured", async () => {
    const program = Effect.gen(function* () {
      const { fs, layer, posts, send, watermark } = yield* setupAlerts(null);

      yield* Effect.gen(function* () {
        const alerts = yield* AlertsService;
        yield* alerts.connected(send);
        yield* waitFor(fs.exists(watermark).pipe(Effect.orDie), (exists) => exists);
        yield* alerts.reconnecting;
        yield* TestClock.adjust("5 minutes");
        yield* alerts.reconnected(send);
        yield* Effect.yieldNow;
        expect(posts).toEqual([]);
      }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()));
    });

    await runScoped(program);
  });
});
