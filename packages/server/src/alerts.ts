import {
  Clock,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Latch,
  Layer,
  Option,
  Path,
  Redacted,
  Schedule,
  Semaphore,
} from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

import { AppConfig } from "./config.ts";
import { errorForLog } from "./logging.ts";
import { GatewayDb } from "./storage/gateway-db.ts";
import type { DiscordError, OutboundMessage } from "./discord/transport.ts";

const WATERMARK_INTERVAL = "60 seconds";
const HEARTBEAT_INTERVAL = "5 minutes";
const HEARTBEAT_TIMEOUT = "10 seconds";
const RECONNECT_ALERT_AFTER_MS = 60_000;

const DURATION_UNITS = [
  ["d", 86_400],
  ["h", 3600],
  ["m", 60],
  ["s", 1],
] as const;

export type AlertSender = (
  channelId: string,
  payload: OutboundMessage,
) => Effect.Effect<unknown, DiscordError>;

interface StartupSnapshot {
  readonly isFirstBoot: boolean;
  readonly previousConnectedAt: number | null;
  readonly unfinishedTurns: number | null;
}

export const formatDuration = (millis: number) => {
  let remaining = Math.max(0, Math.round(millis / 1000));
  const parts: Array<string> = [];
  for (const [label, size] of DURATION_UNITS) {
    const count = Math.floor(remaining / size);
    remaining -= count * size;
    if (count > 0) {
      parts.push(`${count}${label}`);
    }
  }
  if (parts.length === 0) {
    return "0s";
  }
  return parts.slice(0, 2).join(" ");
};

export const postAlert = (channelId: string | undefined, content: string, send: AlertSender) => {
  const logged = Effect.logInfo(content);
  if (channelId === undefined) {
    return logged;
  }
  return logged.pipe(
    Effect.andThen(send(channelId, { content })),
    Effect.catch((error) =>
      Effect.logWarning("Could not post to the alerts channel", errorForLog(error)),
    ),
    Effect.asVoid,
  );
};

const startupNotice = (snapshot: StartupSnapshot, now: number) => {
  if (snapshot.isFirstBoot) {
    return "🟢 beansie-bot started (first boot).";
  }
  const { previousConnectedAt, unfinishedTurns } = snapshot;
  const downtime =
    previousConnectedAt === null ? "unknown" : formatDuration(now - previousConnectedAt);
  return `🟢 beansie-bot started (down ${downtime}, recovering ${unfinishedTurns ?? "unknown"} unfinished turns).`;
};

const makeAlerts = Effect.gen(function* () {
  const { dataDir, discord, heartbeatUrl } = yield* AppConfig;
  const db = yield* GatewayDb;
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;

  const watermarkFile = path.join(dataDir, "last-connected");
  const tempFile = `${watermarkFile}.tmp`;
  const writerOpen = yield* Latch.make();
  const writeLock = yield* Semaphore.make(1);
  let hasStarted = false;
  let isConnected = false;
  let disconnectedAt: number | undefined;

  const writeWatermark = Effect.gen(function* () {
    yield* writerOpen.await;
    const now = yield* DateTime.now;
    yield* writeLock.withPermit(
      fs
        .writeFileString(tempFile, DateTime.formatIso(now))
        .pipe(Effect.andThen(fs.rename(tempFile, watermarkFile))),
    );
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not save the last-connected time", errorForLog(error)),
    ),
  );

  const readPreviousConnectedAt = fs.readFileString(watermarkFile).pipe(
    Effect.map((text) => ({
      isFirstBoot: false,
      previousConnectedAt: Option.match(DateTime.make(text.trim()), {
        onNone: () => null,
        onSome: DateTime.toEpochMillis,
      }),
    })),
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed({ isFirstBoot: true, previousConnectedAt: null }),
    ),
    Effect.catch((error) =>
      Effect.logWarning("Could not read the last-connected time", errorForLog(error)).pipe(
        Effect.as({ isFirstBoot: false, previousConnectedAt: null }),
      ),
    ),
  );

  const countUnfinishedTurns = db.listUnfinishedTurns().pipe(
    Effect.map((turns): number | null => turns.length),
    Effect.catch((error) =>
      Effect.logWarning("Could not count unfinished turns", errorForLog(error)).pipe(
        Effect.as(null),
      ),
    ),
  );

  const post = (content: string, send: AlertSender) =>
    postAlert(discord.alertsChannelId, content, send);

  const postInBackground = (content: string, send: AlertSender) =>
    post(content, send).pipe(Effect.forkIn(scope), Effect.asVoid);

  const ping = (url: Redacted.Redacted<string>) =>
    Effect.gen(function* () {
      const response = yield* http.get(Redacted.value(url));
      yield* Effect.ignore(response.arrayBuffer);
      return response.status;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(HEARTBEAT_TIMEOUT),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.logWarning("Heartbeat ping timed out", { reason: "timeout" }),
          onSome: (status) =>
            status >= 200 && status < 300
              ? Effect.void
              : Effect.logWarning("Heartbeat ping failed", { status }),
        }),
      ),
      Effect.catchTag("HttpClientError", (error) =>
        Effect.logWarning("Heartbeat ping failed", { reason: error.reason._tag }),
      ),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );

  const pingWhileConnected = Effect.suspend(() =>
    heartbeatUrl !== undefined && isConnected ? ping(heartbeatUrl) : Effect.void,
  );

  const announceStartup = Effect.fnUntraced(function* (send: AlertSender) {
    const [previous, unfinishedTurns] = yield* Effect.all(
      [readPreviousConnectedAt, countUnfinishedTurns],
      { concurrency: "unbounded" },
    );
    yield* writerOpen.open;
    const now = yield* Clock.currentTimeMillis;
    yield* post(startupNotice({ ...previous, unfinishedTurns }, now), send);
  });

  const connected = Effect.fn("AlertsService.connected")(function* (send: AlertSender) {
    if (hasStarted) {
      return;
    }
    hasStarted = true;
    isConnected = true;
    disconnectedAt = undefined;
    yield* announceStartup(send).pipe(Effect.forkIn(scope));
  });

  const reconnecting = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    isConnected = false;
    disconnectedAt ??= now;
  });

  const reconnected = Effect.fn("AlertsService.reconnected")(function* (send: AlertSender) {
    const since = disconnectedAt;
    disconnectedAt = undefined;
    isConnected = true;
    if (since === undefined) {
      return;
    }
    yield* writeWatermark.pipe(Effect.forkIn(scope));
    yield* pingWhileConnected.pipe(Effect.forkIn(scope));
    const outage = (yield* Clock.currentTimeMillis) - since;
    if (outage < RECONNECT_ALERT_AFTER_MS) {
      return;
    }
    yield* postInBackground(`🔄 Discord reconnected (was down ${formatDuration(outage)}).`, send);
  });

  const writeWhileConnected = Effect.suspend(() => (isConnected ? writeWatermark : Effect.void));
  yield* writerOpen.await.pipe(
    Effect.andThen(writeWhileConnected.pipe(Effect.repeat(Schedule.spaced(WATERMARK_INTERVAL)))),
    Effect.forkScoped,
  );
  if (heartbeatUrl !== undefined) {
    yield* writerOpen.await.pipe(
      Effect.andThen(pingWhileConnected.pipe(Effect.repeat(Schedule.spaced(HEARTBEAT_INTERVAL)))),
      Effect.forkScoped,
    );
  }

  return { connected, reconnecting, reconnected };
});

export class AlertsService extends Context.Service<
  AlertsService,
  {
    readonly connected: (send: AlertSender) => Effect.Effect<void>;
    readonly reconnecting: Effect.Effect<void>;
    readonly reconnected: (send: AlertSender) => Effect.Effect<void>;
  }
>()("@beansie/server/AlertsService") {
  static readonly layerWithoutHttp = Layer.effect(AlertsService, makeAlerts);

  static readonly layer = AlertsService.layerWithoutHttp.pipe(Layer.provide(FetchHttpClient.layer));
}
