import { createServer } from "node:http";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { ConfigProvider, Effect, FileSystem, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { AppConfig } from "./config.ts";
import { handle, recoverTurns, runScoped, setupDiscord, waitUntil } from "./discord/testing.ts";
import { LogFilesLive } from "./logging.ts";
import { logReport, PiDurableError } from "./runtime/pi-durable.ts";
import { TelemetryLayer, traced } from "./telemetry.ts";

const SENTINEL = "SENTINEL-4471 leaked prompt text";

interface Export {
  readonly path: string;
  readonly body: string;
}

const startCollector = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{ exports: Array<Export>; endpoint: string; close: () => void }>((resolve) => {
        const exports: Array<Export> = [];
        const server = createServer((request, response) => {
          let body = "";
          request.on("data", (chunk: Buffer) => {
            body += chunk.toString("utf8");
          });
          request.on("end", () => {
            exports.push({ path: request.url ?? "", body });
            response.writeHead(200, { "content-type": "application/json" }).end("{}");
          });
        });
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          const port = typeof address === "object" && address !== null ? address.port : 0;
          resolve({
            exports,
            endpoint: `http://127.0.0.1:${port}`,
            close: () => server.close(),
          });
        });
      }),
  ),
  ({ close }) => Effect.sync(close),
);

const observability = (baseDir: string, endpoint: string) =>
  TelemetryLayer.pipe(
    Layer.provideMerge(LogFilesLive),
    Layer.provide(AppConfig.layerFrom(baseDir, "config.yaml")),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
          OTEL_TRACES_EXPORTER: "otlp",
          OTEL_LOGS_EXPORTER: "otlp",
        }),
      ),
    ),
  );

const failingTurn = Effect.fnUntraced(function* () {
  const { baseDir, discord, faux, layer } = yield* setupDiscord();
  faux.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: SENTINEL }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: SENTINEL }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: SENTINEL }),
  ]);
  const general = discord.addChannel("general");
  const message = discord.post(general, "hello");
  return { baseDir, layer, message, run: handle(message) };
});

describe("TelemetryLayer", () => {
  it("exports spans and logs over OTLP without provider error text, alongside log files", async () => {
    const program = Effect.gen(function* () {
      const collector = yield* startCollector;
      const { baseDir, layer, message, run } = yield* failingTurn();

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        yield* run;
        expect(message.reactions.has("❌")).toBe(true);
        yield* logReport({ kind: "listener_error", error: new Error(SENTINEL) });
        yield* Effect.logWarning("Probe fields", { error: SENTINEL, cause: SENTINEL, line: 7 });
        yield* traced("Probe.fail", { "probe.id": 1 })(
          new PiDurableError({ operation: "probe", reason: "turn_failed", message: SENTINEL }),
        ).pipe(Effect.ignore);
        yield* Effect.fn("Probe.die")(() => Effect.die(new Error(SENTINEL)))().pipe(Effect.exit);
      }).pipe(
        Effect.provide(layer),
        Effect.provide(observability(baseDir, collector.endpoint)),
        Effect.scoped,
      );

      const traces = collector.exports.filter(({ path }) => path === "/v1/traces");
      const logs = collector.exports.filter(({ path }) => path === "/v1/logs");
      const exported = collector.exports.map(({ body }) => body).join("\n");
      expect(exported).not.toContain("SENTINEL");
      expect(exported).not.toContain("leaked prompt");

      const spans = traces.map(({ body }) => body).join("\n");
      expect(spans).toContain('"name":"DiscordRouter.handleTurn"');
      expect(spans).toContain('"name":"PiDurableService.startTurn"');
      expect(spans).toContain('"stringValue":"turn_failed"');
      expect(spans).toContain('"name":"Probe.die"');
      expect(spans).toContain(message.id);

      const records = logs.map(({ body }) => body).join("\n");
      expect(records).toContain("Discord turn failed");
      expect(records).toContain("pi-durable report");
      expect(records).toContain("listener_error");
      expect(records).toContain("Probe fields");

      const fs = yield* FileSystem.FileSystem;
      const [file = ""] = yield* fs.readDirectory(`${baseDir}/data/logs`);
      const local = yield* fs.readFileString(`${baseDir}/data/logs/${file}`);
      expect(local).toContain("Discord turn failed");
      expect(local).toContain("pi-durable report");
    });

    await runScoped(program);
  }, 20_000);

  it("never fails a turn when the collector is unreachable", async () => {
    const program = Effect.gen(function* () {
      const { baseDir, discord, faux, layer } = yield* setupDiscord();
      faux.setResponses([fauxAssistantMessage("still here")]);
      const general = discord.addChannel("general");
      const message = discord.post(general, "hello");

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        yield* handle(message);
        yield* waitUntil(() => message.reactions.has("✅"));
        expect(discord.replyTo(message)?.content).toBe("still here");
      }).pipe(
        Effect.provide(layer),
        Effect.provide(observability(baseDir, "http://127.0.0.1:9")),
        Effect.scoped,
      );
    });

    await runScoped(program);
  }, 20_000);
});
