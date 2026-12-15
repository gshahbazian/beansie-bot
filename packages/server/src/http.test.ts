import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { NodeHttpServer } from "@effect/platform-node";
import { ConfigProvider, Context, Effect, Fiber, FileSystem, Layer, Option, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, it } from "vitest";

import { BeansieMcpService } from "./mcp/service.ts";
import { BrowseService } from "./browse/client.ts";
import { AppConfig, ConfigError } from "./config.ts";
import { DiscordService } from "./discord/client.ts";
import { echoPrompts, runScoped, waitUntil } from "./discord/testing.ts";
import { SessionsSseRouteLayer } from "./http-sse.ts";
import { BeansieApiLayer, LoopbackGuardLayer } from "./http.ts";
import { DreamService } from "./memory/dream.ts";
import { MemoryStore } from "./memory/store.ts";
import { CliStatusBus } from "./runtime/cli-providers/status.ts";
import { HostEnvironment } from "./runtime/host-env.ts";
import { BackendRouter } from "./runtime/models.ts";
import { PiDurableService } from "./runtime/pi-durable.ts";
import { DbError, GatewayDb } from "./storage/gateway-db.ts";
import { T3CodeService } from "./t3/client.ts";
import { SchedulerService } from "./watchers/scheduler.ts";
import type { BrowseHealth } from "./browse/client.ts";
import type { DiscordHealth } from "./discord/client.ts";

const CHANNEL = "100000000000000010";

const SessionRef = Schema.Struct({ sessionId: Schema.String });
const TurnRef = Schema.Struct({ userEntryId: Schema.String });
const SessionMessages = Schema.Struct({ messages: Schema.Array(Schema.Unknown) });
const HelloFrame = Schema.Struct({ sessionId: Schema.String, connectedAt: Schema.String });
const SnapshotFrame = Schema.Struct({
  sessionId: Schema.String,
  modelId: Schema.NullOr(Schema.String),
  busy: Schema.Boolean,
  messageCount: Schema.Number,
  lastEntryId: Schema.NullOr(Schema.String),
});
const DeltaFrame = Schema.Struct({
  busy: Schema.Boolean,
  entries: Schema.Array(
    Schema.Struct({ messages: Schema.Array(Schema.Struct({ role: Schema.String })) }),
  ),
});

const decodeFrames =
  <A>(decode: (input: string) => A) =>
  (text: string, event: string) =>
    text
      .split("\n\n")
      .filter((frame) => frame.startsWith(`event: ${event}\n`))
      .map((frame) => decode(frame.slice(frame.indexOf("data: ") + 6)));

const helloFrames = decodeFrames(Schema.decodeUnknownSync(Schema.fromJsonString(HelloFrame)));
const snapshotFrames = decodeFrames(Schema.decodeUnknownSync(Schema.fromJsonString(SnapshotFrame)));
const deltaFrames = decodeFrames(Schema.decodeUnknownSync(Schema.fromJsonString(DeltaFrame)));

interface Faults {
  discord: DiscordHealth;
  browse: BrowseHealth;
  failPing: boolean;
  failUnfinishedTurns: boolean;
}

const dbFault = (operation: string) =>
  new DbError({ operation, message: "disk I/O error", cause: new Error("disk I/O error") });

const writeConfig = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(
    `${baseDir}/config.yaml`,
    "dataDir: ./data\nmodels:\n  default: faux/small\n  dream: faux/large\n",
  );
  return baseDir;
});

const setupHttp = Effect.fnUntraced(function* () {
  const baseDir = yield* writeConfig();
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "small" }, { id: "large" }],
    tokensPerSecond: 200,
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const faults: Faults = {
    discord: { status: "disabled" },
    browse: { status: "disabled" },
    failPing: false,
    failUnfinishedTurns: false,
  };

  const FaultyGatewayDb = Layer.effect(
    GatewayDb,
    Effect.map(GatewayDb, (db) => ({
      ...db,
      ping: () => (faults.failPing ? Effect.fail(dbFault("ping")) : db.ping()),
      listUnfinishedTurns: () =>
        faults.failUnfinishedTurns
          ? Effect.fail(dbFault("listUnfinishedTurns"))
          : db.listUnfinishedTurns(),
    })),
  ).pipe(Layer.provide(GatewayDb.layer));

  const FakeDiscordService = Layer.succeed(DiscordService, {
    getHealth: () => Effect.sync(() => faults.discord),
    sendChannelMessage: () => Effect.die("unused"),
    createThread: () => Effect.die("unused"),
    withChannelLock: (_channelId, effect) => effect,
  });

  const FakeBrowseService = Layer.succeed(BrowseService, {
    getHealth: () => Effect.sync(() => faults.browse),
    listTools: () => Effect.die("unused"),
    callTool: () => Effect.die("unused"),
  });

  const watches = { open: 0 };
  const trackWatch = Effect.acquireRelease(
    Effect.sync(() => {
      watches.open += 1;
    }),
    () =>
      Effect.sync(() => {
        watches.open -= 1;
      }),
  );
  const CountedPiDurable = Layer.effect(
    PiDurableService,
    Effect.map(PiDurableService, (pi) => ({
      ...pi,
      observeSession: (sessionId: string) =>
        pi.observeSession(sessionId).pipe(Effect.tap(() => trackWatch)),
    })),
  ).pipe(Layer.provide(PiDurableService.layer), Layer.provide(BeansieMcpService.layerDisabled));

  const services = yield* Layer.build(
    Layer.mergeAll(DreamService.layer, FakeDiscordService).pipe(
      Layer.provideMerge(CountedPiDurable),
      Layer.provideMerge(SchedulerService.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          FaultyGatewayDb,
          MemoryStore.layer,
          T3CodeService.layer,
          FakeBrowseService,
          BackendRouter.layerModels(models),
        ),
      ),
      Layer.provide(Layer.mergeAll(CliStatusBus.layer, HostEnvironment.layerFrom(baseDir))),
      Layer.provide(AppConfig.layerFrom(baseDir, "config.yaml")),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
    ),
  );

  const { handler, dispose } = HttpRouter.toWebHandler(
    Layer.mergeAll(BeansieApiLayer, SessionsSseRouteLayer, LoopbackGuardLayer).pipe(
      Layer.provideMerge(HttpRouter.layer),
      Layer.provide(NodeHttpServer.layerHttpServices),
      Layer.provide(Layer.succeedContext(services)),
    ),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));

  const send = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    Effect.promise(() =>
      handler(
        new Request(`http://127.0.0.1${path}`, {
          method,
          headers: { host: "127.0.0.1:4242", "content-type": "application/json", ...headers },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        }),
      ),
    );

  const call = Effect.fnUntraced(function* (method: string, path: string, body?: unknown) {
    const response = yield* send(method, path, body);
    const json: unknown = yield* Effect.promise(() => response.json());
    return { status: response.status, json };
  });

  return { faux, faults, watches, services, send, call };
});

const readFrames = (body: ReadableStream<Uint8Array>, isDone: (text: string) => boolean) =>
  Effect.promise(async () => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!isDone(text)) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    return text;
  });

describe("beansie-bot HTTP API", () => {
  it("reports real health, guards loopback access, and rejects remote binding", async () => {
    const program = Effect.gen(function* () {
      const { faults, send, call } = yield* setupHttp();

      expect(yield* call("GET", "/health")).toMatchObject({
        status: 200,
        json: {
          status: "ok",
          service: "beansie-bot",
          database: "ok",
          unfinishedTurns: 0,
          discord: { status: "disabled" },
          browse: { status: "disabled" },
        },
      });

      faults.discord = { status: "ready", guildId: "100000000000000001", pingMs: 42 };
      faults.browse = { status: "idle" };
      expect(yield* call("GET", "/health")).toMatchObject({
        status: 200,
        json: { status: "ok", browse: { status: "idle" } },
      });
      faults.browse = { status: "error" };
      expect(yield* call("GET", "/health")).toMatchObject({
        status: 200,
        json: { status: "ok", browse: { status: "error" } },
      });

      faults.discord = { status: "disconnected", guildId: "100000000000000001" };
      expect(yield* call("GET", "/health")).toMatchObject({
        status: 503,
        json: { status: "degraded", database: "ok", discord: { status: "disconnected" } },
      });

      faults.discord = { status: "disabled" };
      faults.failPing = true;
      expect(yield* call("GET", "/health")).toMatchObject({
        status: 503,
        json: { status: "degraded", database: "error", unfinishedTurns: null },
      });

      faults.failPing = false;
      faults.failUnfinishedTurns = true;
      expect(yield* call("GET", "/health")).toMatchObject({
        status: 503,
        json: { database: "error", unfinishedTurns: null },
      });

      const forbidden = [
        { host: "evil.example:4242" },
        { origin: "http://127.0.0.1:4242" },
        { "sec-fetch-site": "cross-site" },
      ];
      for (const headers of forbidden) {
        expect((yield* send("GET", "/sessions", undefined, headers)).status).toBe(403);
      }
      expect((yield* send("GET", "/sessions", undefined, { host: "localhost:4242" })).status).toBe(
        200,
      );

      const baseDir = yield* writeConfig();
      const exposed = yield* Layer.build(AppConfig.layerFrom(baseDir, "config.yaml")).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ HOST: "0.0.0.0" }))),
        Effect.flip,
      );
      expect(exposed).toBeInstanceOf(ConfigError);
    });

    await runScoped(program);
  });

  it("creates, prompts, re-models, forks, lists, and stops sessions", async () => {
    const program = Effect.gen(function* () {
      const { faux, services, call } = yield* setupHttp();
      const gateway = Context.get(services, GatewayDb);
      const pi = Context.get(services, PiDurableService);
      faux.setResponses([echoPrompts, echoPrompts]);

      const created = yield* call("POST", "/sessions", { modelId: "faux/large" });
      expect(created).toMatchObject({ status: 201, json: { modelId: "faux/large" } });
      const { sessionId } = Schema.decodeUnknownSync(SessionRef)(created.json);

      expect((yield* call("POST", `/sessions/${sessionId}/messages`, { text: " " })).status).toBe(
        400,
      );
      const reply = yield* call("POST", `/sessions/${sessionId}/messages`, {
        text: "hello",
        requestId: "r1",
      });
      expect(reply).toMatchObject({
        status: 200,
        json: { sessionId, text: "large heard [hello]" },
      });
      const { userEntryId } = Schema.decodeUnknownSync(TurnRef)(reply.json);

      yield* gateway.upsertChannelSession({
        discordChannelId: CHANNEL,
        sessionId,
        parentChannelId: null,
        parentSessionId: null,
        forkEntryId: null,
        sourceChannelId: null,
        kind: "channel",
        modelOverride: "faux/large",
      });
      const isRecorded = (requestId: string) =>
        pi.resumeTurn(sessionId, requestId).pipe(Effect.map(Option.isSome), Effect.scoped);
      expect(yield* isRecorded("http:r1")).toBe(true);
      expect(yield* isRecorded("r1")).toBe(false);

      expect(
        yield* call("PATCH", `/sessions/${sessionId}/model`, {
          modelId: "faux/small",
          thinkingLevel: "low",
        }),
      ).toMatchObject({
        status: 200,
        json: { sessionId, modelId: "faux/small", thinkingLevel: "low" },
      });
      const binding = yield* gateway.getChannelSession(CHANNEL);
      expect(Option.getOrThrow(binding).modelOverride).toBe("faux/small");

      const detail = yield* call("GET", `/sessions/${sessionId}`);
      expect(detail).toMatchObject({
        status: 200,
        json: { sessionId, modelId: "faux/small", busy: false, discordChannelId: CHANNEL },
      });
      expect(Schema.decodeUnknownSync(SessionMessages)(detail.json).messages).toHaveLength(2);

      const forked = yield* call("POST", `/sessions/${sessionId}/fork`, {
        entryId: userEntryId,
        modelId: "faux/small",
      });
      expect(forked).toMatchObject({
        status: 201,
        json: { parentSessionId: sessionId, forkEntryId: userEntryId, modelId: "faux/small" },
      });
      const forkId = Schema.decodeUnknownSync(SessionRef)(forked.json).sessionId;

      const listed = yield* call("GET", "/sessions");
      expect(listed).toMatchObject({
        status: 200,
        json: {
          sessions: [
            { sessionId, parentSessionId: null, discordChannelId: CHANNEL },
            { sessionId: forkId, parentSessionId: sessionId, discordChannelId: null },
          ],
        },
      });

      expect(yield* call("POST", `/sessions/${sessionId}/stop`)).toEqual({
        status: 200,
        json: { ok: true },
      });

      expect(
        (yield* call("POST", `/sessions/${sessionId}/messages`, { text: "bound" })).status,
      ).toBe(200);
      expect(Option.getOrThrow(yield* pi.getSession(sessionId)).cwd).toContain(
        `/channels/channel-${CHANNEL}`,
      );
      expect((yield* call("GET", "/sessions/999999")).status).toBe(404);
      expect((yield* call("POST", "/sessions/999999/stop")).status).toBe(404);
      expect(
        (yield* call("POST", `/sessions/${sessionId}/fork`, { entryId: "999999" })).status,
      ).toBe(404);
    });

    await runScoped(program);
  });

  it("reports, reschedules, and runs the nightly dream", async () => {
    const program = Effect.gen(function* () {
      const { faux, services, call } = yield* setupHttp();

      expect(yield* call("GET", "/dream")).toMatchObject({
        status: 200,
        json: {
          enabled: true,
          schedule: "0 3 * * *",
          nextRunAt: expect.any(String),
          isRunning: false,
          lastRun: null,
        },
      });
      expect((yield* call("PATCH", "/dream/schedule", { schedule: "not cron" })).status).toBe(400);
      expect(yield* call("PATCH", "/dream/schedule", { enabled: false })).toMatchObject({
        status: 200,
        json: { enabled: false, schedule: "0 3 * * *", nextRunAt: null },
      });
      expect(
        yield* call("PATCH", "/dream/schedule", { schedule: "30 4 * * *", enabled: true }),
      ).toMatchObject({
        status: 200,
        json: { enabled: true, schedule: "30 4 * * *", nextRunAt: expect.any(String) },
      });
      expect(yield* call("PATCH", "/dream/schedule", { schedule: "0 3 31 2 *" })).toMatchObject({
        status: 400,
        json: { message: expect.stringContaining('Invalid cron expression "0 3 31 2 *"') },
      });
      expect(yield* call("GET", "/dream")).toMatchObject({
        json: { enabled: true, schedule: "30 4 * * *" },
      });

      expect(yield* call("POST", "/dream")).toEqual({
        status: 200,
        json: {
          runId: 1,
          status: "noop",
          gitCommitSha: null,
          summary: "Nothing new to consolidate.",
          diffStat: "",
          hasMore: false,
        },
      });
      expect(yield* call("GET", "/dream")).toMatchObject({
        json: { lastRun: { id: 1, status: "completed" } },
      });

      const store = Context.get(services, MemoryStore);
      const { promise: opened, resolve: release } = Promise.withResolvers<void>();
      const model = { reached: false };
      const output = {
        memoryMd: "# Memory",
        projectsMd: "# Projects",
        environmentMd: "# Environment",
        shortTermMd: "# Short-Term Memory",
        changelog: "- Consolidated a note",
        summary: "Consolidated a note.",
      };
      faux.setResponses([
        async () => {
          model.reached = true;
          await opened;
          return fauxAssistantMessage(JSON.stringify(output));
        },
        fauxAssistantMessage("not json"),
      ]);

      yield* store.appendShortTerm({ note: "consolidate me" });
      const first = yield* Effect.forkChild(call("POST", "/dream"));
      yield* waitUntil(() => model.reached);
      expect(yield* call("POST", "/dream")).toMatchObject({
        status: 409,
        json: { message: "A dream run is already in progress." },
      });
      release();
      expect(yield* Fiber.join(first)).toMatchObject({
        status: 200,
        json: { runId: 2, status: "completed", summary: "Consolidated a note." },
      });

      yield* store.appendShortTerm({ note: "consolidate me again" });
      expect(yield* call("POST", "/dream")).toMatchObject({
        status: 502,
        json: {
          message: expect.stringContaining("⚠️ Nightly dream run #3 failed (invalid_output): "),
        },
      });
    });

    await runScoped(program);
  });

  it("streams hello, snapshot, and live deltas from one watch until the client leaves", async () => {
    const program = Effect.gen(function* () {
      const { faux, watches, send, call } = yield* setupHttp();
      faux.setResponses([echoPrompts]);

      expect((yield* send("GET", "/sessions/999999/events")).status).toBe(404);
      expect((yield* send("HEAD", "/sessions/999999/events")).status).toBe(404);

      const created = yield* call("POST", "/sessions", {});
      const { sessionId } = Schema.decodeUnknownSync(SessionRef)(created.json);

      const events = yield* send("GET", `/sessions/${sessionId}/events`);
      expect(events.status).toBe(200);
      expect(events.headers.get("content-type")).toContain("text/event-stream");
      const body = events.body;
      if (body === null) {
        return yield* Effect.die("The event stream has no body");
      }

      const turn = yield* call("POST", `/sessions/${sessionId}/messages`, {
        text: "watch me",
      }).pipe(Effect.forkChild);
      const text = yield* readFrames(body, (received) =>
        received.includes("small heard [watch me]"),
      );
      yield* Fiber.join(turn);

      expect(helloFrames(text, "hello")).toEqual([{ sessionId, connectedAt: expect.any(String) }]);
      expect(snapshotFrames(text, "snapshot")).toEqual([
        { sessionId, modelId: "faux/small", busy: false, messageCount: 0, lastEntryId: null },
      ]);
      const deltas = deltaFrames(text, "delta");
      expect(deltas.some((delta) => delta.busy)).toBe(true);
      const roles = deltas.flatMap((delta) =>
        delta.entries.flatMap((entry) => entry.messages.map((message) => message.role)),
      );
      expect(roles).toEqual(["user", "assistant"]);

      const after = yield* call("GET", `/sessions/${sessionId}`);
      expect(after).toMatchObject({ status: 200, json: { busy: false } });
      yield* waitUntil(() => watches.open === 0);

      expect((yield* send("HEAD", `/sessions/${sessionId}/events`)).status).toBe(200);
      expect(watches.open).toBe(0);

      const unread = yield* send("GET", `/sessions/${sessionId}/events`);
      expect(watches.open).toBe(1);
      yield* Effect.promise(() => unread.body?.cancel() ?? Promise.resolve());
      yield* waitUntil(() => watches.open === 0);
    });

    await runScoped(program);
  });
});
