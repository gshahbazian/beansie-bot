import { setTimeout as delay } from "node:timers/promises";
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Logger, Tracer } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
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

const HEARTBEAT_URL = "https://hc-ping.example/secret-check-7781";

type PingReply = number | "fail" | "hang";

const mockHttp = (replies: Array<PingReply>) => {
  const requests: Array<{ readonly url: string; readonly headers: ReadonlyArray<string> }> = [];
  const client = HttpClient.make((request, url) =>
    Effect.suspend(() => {
      requests.push({ url: url.href, headers: Object.keys(request.headers) });
      const reply = replies.shift() ?? 200;
      if (reply === "hang") {
        return Effect.never;
      }
      if (reply === "fail") {
        const reason = new HttpClientError.TransportError({
          request,
          description: `could not reach ${url.href}`,
        });
        return Effect.fail(new HttpClientError.HttpClientError({ reason }));
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(reply === 204 ? null : "ok", { status: reply }),
        ),
      );
    }),
  );
  return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const setupAlerts = Effect.fnUntraced(function* (
  alertsChannelId: string | null,
  replies: Array<PingReply> = [],
  env: Record<string, string> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  const discord =
    alertsChannelId === null ? "" : `discord:\n  alertsChannelId: "${alertsChannelId}"\n`;
  yield* fs.writeFileString(`${baseDir}/config.yaml`, `dataDir: ./data\n${discord}`);
  yield* fs.makeDirectory(`${baseDir}/data`);

  const posts: Array<{ channelId: string; content: string }> = [];
  const send: AlertSender = (channelId, { content }) =>
    Effect.sync(() => posts.push({ channelId, content }));
  const http = mockHttp(replies);
  const layer = AlertsService.layerWithoutHttp.pipe(
    Layer.provideMerge(GatewayDb.layer),
    Layer.provide(http.layer),
    Layer.provide(AppConfig.layerFrom(baseDir, "config.yaml")),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
  );
  const watermark = `${baseDir}/data/last-connected`;
  return { fs, layer, posts, send, watermark, requests: http.requests };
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

  it("pings the heartbeat URL every 5 minutes only while connected, without logging or tracing it", async () => {
    const logs: Array<string> = [];
    const spans: Array<Tracer.NativeSpan> = [];
    const capture = Logger.make((options) => {
      logs.push(Logger.formatJson.log(options));
    });
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });

    const program = Effect.gen(function* () {
      const { layer, posts, send, requests } = yield* setupAlerts(
        ALERTS,
        [200, 200, 500, "fail", "hang", 204],
        { HEARTBEAT_URL },
      );
      const pings = Effect.sync(() => requests.length);

      yield* Effect.gen(function* () {
        const alerts = yield* AlertsService;
        yield* alerts.connected(send);
        yield* alerts.reconnecting;
        yield* waitFor(
          Effect.sync(() => posts.length),
          (count) => count === 1,
        );
        yield* TestClock.adjust("5 minutes");
        expect(requests).toEqual([]);

        yield* alerts.reconnected(send);
        yield* waitFor(pings, (count) => count === 1);
        expect(requests[0]?.url).toBe(HEARTBEAT_URL);
        expect(requests[0]?.headers).not.toContain("traceparent");

        yield* TestClock.adjust("5 minutes");
        yield* waitFor(pings, (count) => count === 2);
        yield* TestClock.adjust("5 minutes");
        yield* waitFor(pings, (count) => count === 3);
        yield* TestClock.adjust("5 minutes");
        yield* waitFor(pings, (count) => count === 4);
        yield* TestClock.adjust("5 minutes");
        yield* waitFor(pings, (count) => count === 5);
        yield* TestClock.adjust("10 seconds");
        yield* waitFor(
          Effect.sync(() => logs.filter((line) => line.includes("Heartbeat ping")).length),
          (count) => count === 3,
        );

        yield* alerts.reconnecting;
        yield* TestClock.adjust("15 minutes");
        expect(requests).toHaveLength(5);
        yield* alerts.reconnected(send);
        yield* waitFor(pings, (count) => count === 6);
      }).pipe(
        Effect.provide(layer),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([capture])),
        Effect.withTracer(tracer),
      );
    });

    await runScoped(program);

    const failures = logs.filter((line) => line.includes("Heartbeat ping"));
    expect(failures.join("\n")).toContain('"status":500');
    expect(failures.join("\n")).toContain('"reason":"TransportError"');
    expect(failures.join("\n")).toContain('"reason":"timeout"');
    expect(logs.join("\n")).not.toContain("secret-check");
    const traced = spans.map((span) => JSON.stringify([span.name, [...span.attributes]]));
    expect(traced.join("\n")).not.toContain("secret-check");
  });
});
