import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { NodeServices } from "@effect/platform-node";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Schedule,
  Stream,
} from "effect";
import { describe, expect, it } from "vitest";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { Message, TranscriptContext } from "@earendil-works/pi-ai";

import { BeansieMcpService } from "../mcp/service.ts";
import { BrowseService } from "../browse/client.ts";
import { AppConfig } from "../config.ts";
import { MemoryStore } from "../memory/store.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import { T3CodeService } from "../t3/client.ts";
import { SchedulerService } from "../watchers/scheduler.ts";
import { CliStatusBus } from "./cli-providers/status.ts";
import { HostEnvironment } from "./host-env.ts";
import { BackendRouter } from "./models.ts";
import { PiDurableService, TurnEvent } from "./pi-durable.ts";

const MOCK_CODEX = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";

appendFileSync(join(dirname(process.argv[1]), "runs"), "x");
const lines = [
  { type: "item.started", item: { type: "command_execution", command: "pwd" } },
  { type: "item.completed", item: { type: "agent_message", text: process.cwd() } },
  { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } },
];
let prompt = "";
process.stdin.on("data", (chunk) => (prompt += chunk)).on("end", () => {
  const crash = prompt.includes("crash");
  for (const line of crash ? lines.slice(0, 1) : lines) console.log(JSON.stringify(line));
  if (crash) console.error("connection closed");
  process.exitCode = crash ? 1 : 0;
});
`;

const messageText = (message: Message) => {
  if (message.role === "system") {
    return [];
  }
  if (typeof message.content === "string") {
    return [message.content];
  }
  return message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
};

const echoTranscript: FauxResponseFactory = (context: TranscriptContext, _options, _state, model) =>
  fauxAssistantMessage(`${model.id} saw [${context.messages.flatMap(messageText).join(" | ")}]`);

const neverAnswer: FauxResponseFactory = (_context, options) =>
  new Promise((_resolve, reject) => {
    options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  });

const setup = Effect.fnUntraced(function* (
  cliEnv?: Record<string, string>,
  defaultModel = "faux/small",
) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(
    `${baseDir}/config.yaml`,
    `dataDir: ./data\nmodels:\n  default: ${defaultModel}\n`,
  );

  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "small" }, { id: "large", contextWindow: 40_000 }],
  });
  const cli = fauxProvider({
    api: "cli",
    provider: "cli-faux",
    models: [{ id: "default", contextWindow: 40_000 }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  models.setProvider(cli.provider);

  const router = cliEnv === undefined ? BackendRouter.layerModels(models) : BackendRouter.layer;
  const layer = PiDurableService.layer.pipe(
    Layer.provide(BeansieMcpService.layerDisabled),
    Layer.provide(SchedulerService.layer),
    Layer.provide(
      Layer.mergeAll(
        router,
        GatewayDb.layer,
        MemoryStore.layer,
        T3CodeService.layer,
        BrowseService.layerDisabled,
      ),
    ),
    Layer.provide(CliStatusBus.layer),
    Layer.provide(HostEnvironment.layerFrom(baseDir)),
    Layer.provide(AppConfig.layerFrom(baseDir, "config.yaml")),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(cliEnv ?? {}))),
  );
  return { faux, cli, layer };
});

const runScoped = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

const ask = Effect.fnUntraced(function* (sessionId: string, input: string) {
  const service = yield* PiDurableService;
  const events = yield* Stream.runCollect(service.sendMessage(sessionId, input));
  const completed = events.find(TurnEvent.$is("Completed"));
  if (completed === undefined) {
    return yield* Effect.die("The turn did not complete");
  }
  return { ...completed, events };
});

const readSession = Effect.fnUntraced(function* (sessionId: string) {
  const service = yield* PiDurableService;
  return Option.getOrThrow(yield* service.getSession(sessionId));
});

describe("PiDurableService", () => {
  it("switches models, forks from a past entry, and resumes an interrupted turn after reopening", async () => {
    const program = Effect.gen(function* () {
      const { faux, layer } = yield* setup();
      faux.setResponses([echoTranscript, echoTranscript, echoTranscript, neverAnswer]);

      const { parent, fork, forkPoint } = yield* Effect.gen(function* () {
        const service = yield* PiDurableService;
        const parentId = yield* service.createSession({ thinkingLevel: "off" });

        const first = yield* ask(parentId, "one");
        expect(first.text).toBe("small saw [one]");

        yield* service.setModel(parentId, "faux/large");
        const second = yield* ask(parentId, "two");
        expect(second.text).toBe("large saw [one | small saw [one] | two]");

        const forkId = yield* service.forkSession(parentId, first.entryId);
        const branched = yield* ask(forkId, "other");
        expect(branched.text).toBe("small saw [one | small saw [one] | other]");

        yield* service
          .sendMessage(parentId, "three")
          .pipe(Stream.takeUntil(TurnEvent.$is("Accepted")), Stream.runDrain);
        yield* Effect.sync(() => faux.getPendingResponseCount()).pipe(
          Effect.repeat({ until: (count) => count === 0, schedule: Schedule.spaced("10 millis") }),
        );
        return { parent: parentId, fork: forkId, forkPoint: first.entryId };
      }).pipe(Effect.provide(layer));

      faux.setResponses([echoTranscript]);
      yield* Effect.gen(function* () {
        const resumed = yield* readSession(parent).pipe(
          Effect.repeat({
            until: (session) => !session.busy,
            schedule: Schedule.spaced("20 millis"),
          }),
        );
        expect(resumed.modelId).toBe("faux/large");
        expect(resumed.messages.map(({ message }) => messageText(message).join(""))).toEqual([
          "one",
          "small saw [one]",
          "two",
          "large saw [one | small saw [one] | two]",
          "three",
          "large saw [one | small saw [one] | two | large saw [one | small saw [one] | two] | three]",
        ]);

        expect(yield* readSession(fork)).toMatchObject({
          parentSessionId: parent,
          forkEntryId: forkPoint,
          modelId: "faux/small",
          messages: [{}, { entryId: forkPoint }, {}, {}],
        });
      }).pipe(Effect.provide(layer));
    });

    await runScoped(Effect.scoped(program));
  }, 15_000);

  it("streams tool activity and reports an aborted turn", async () => {
    const program = Effect.gen(function* () {
      const { faux, layer } = yield* setup();
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("bash", { command: "pwd" }, { id: "call-1" })], {
          stopReason: "toolUse",
        }),
        echoTranscript,
        neverAnswer,
      ]);

      yield* Effect.gen(function* () {
        const service = yield* PiDurableService;
        const sessionId = yield* service.createSession({ cwd: "/usr/bin" });

        const turn = yield* ask(sessionId, "where are you?");
        expect(turn.text).toContain("/usr/bin");
        expect(turn.events).toContainEqual(
          TurnEvent.ToolCall({ callId: "call-1", name: "bash", arguments: { command: "pwd" } }),
        );
        expect(turn.events).toContainEqual(
          TurnEvent.ToolResult({ callId: "call-1", name: "bash", isError: false }),
        );
        const deltas = turn.events.filter(TurnEvent.$is("TextDelta"));
        expect(deltas.map((event) => event.text).join("")).toBe(turn.text);

        const pending = yield* service
          .sendMessage(sessionId, "keep going")
          .pipe(Stream.runDrain, Effect.flip, Effect.forkChild);
        yield* readSession(sessionId).pipe(
          Effect.repeat({
            until: (session) => session.busy,
            schedule: Schedule.spaced("10 millis"),
          }),
        );
        yield* service.abortTurn(sessionId);
        expect(yield* Fiber.join(pending)).toMatchObject({ reason: "turn_aborted" });
      }).pipe(Effect.provide(layer));
    });

    await runScoped(Effect.scoped(program));
  }, 15_000);

  it("replays a repeated request from its record instead of running it again", async () => {
    const program = Effect.gen(function* () {
      const { faux, layer } = yield* setup();
      const laterTurns = Array.from({ length: 30 }, (_, index) => `later ${index}`);
      faux.setResponses([
        fauxAssistantMessage("first answer"),
        ...laterTurns.map(() => fauxAssistantMessage("later answer")),
      ]);

      yield* Effect.gen(function* () {
        const service = yield* PiDurableService;
        const sessionId = yield* service.createSession();
        const request = Stream.unwrap(
          service.startTurn(sessionId, "one", { requestId: "request-1" }),
        ).pipe(Stream.runCollect);

        const original = yield* request;
        yield* Effect.forEach(laterTurns, (input) => ask(sessionId, input));
        const replayed = yield* request;

        expect(replayed).toEqual([
          original.find(TurnEvent.$is("Accepted")),
          original.find(TurnEvent.$is("Completed")),
        ]);
        expect(faux.state.callCount).toBe(1 + laterTurns.length);
      }).pipe(Effect.provide(layer));
    });

    await runScoped(Effect.scoped(program));
  });

  it("answers a queued turn after the turn before it fails", async () => {
    const program = Effect.gen(function* () {
      const { faux, layer } = yield* setup();
      const failFirst = yield* Deferred.make<void>();
      faux.setResponses([
        async () => {
          await Effect.runPromise(Deferred.await(failFirst));
          return fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid request" });
        },
        fauxAssistantMessage("second answer"),
      ]);

      yield* Effect.gen(function* () {
        const service = yield* PiDurableService;
        const sessionId = yield* service.createSession();
        const first = yield* service
          .sendMessage(sessionId, "one")
          .pipe(Stream.runDrain, Effect.flip, Effect.forkChild);
        yield* Effect.sync(() => faux.state.callCount).pipe(
          Effect.repeat({ until: (count) => count === 1, schedule: Schedule.spaced("10 millis") }),
        );
        const second = yield* Effect.forkChild(ask(sessionId, "two"));
        yield* Effect.sleep("50 millis");
        yield* Deferred.succeed(failFirst, undefined);

        expect(yield* Fiber.join(first)).toMatchObject({ reason: "turn_failed" });
        expect((yield* Fiber.join(second)).text).toBe("second answer");
      }).pipe(Effect.provide(layer));
    });

    await runScoped(Effect.scoped(program));
  });

  it("runs CLI turns in the session directory and reports their tool activity", async () => {
    const program = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workDir = yield* Effect.flatMap(fs.makeTempDirectoryScoped(), fs.realPath);
      const binary = `${workDir}/mock-codex.mjs`;
      yield* fs.writeFileString(binary, MOCK_CODEX);
      yield* fs.chmod(binary, 0o755);
      const { layer } = yield* setup({ CLI_CODEX_PATH: binary });

      yield* Effect.gen(function* () {
        const service = yield* PiDurableService;
        const parent = yield* service.createSession({
          sessionModelOverride: "cli-codex/default",
          cwd: workDir,
        });
        const first = yield* ask(parent, "where are you?");
        expect(first.text).toBe(workDir);
        expect(first.events.filter(TurnEvent.$is("CliToolUse"))).toMatchObject([
          { name: "shell", detail: "pwd" },
        ]);

        const fork = yield* service.forkSession(parent, first.entryId);
        expect((yield* ask(fork, "and now?")).text).toBe(workDir);

        yield* fs.writeFileString(`${workDir}/runs`, "");
        expect((yield* ask(parent, "crash")).text).toContain("not retried");
        expect(yield* fs.readFileString(`${workDir}/runs`)).toBe("x");
      }).pipe(Effect.provide(layer));
    });

    await runScoped(Effect.scoped(program));
  });

  it("compacts CLI sessions with a native model and preserves tool logs across model switches", async () => {
    const program = Effect.gen(function* () {
      const { faux, cli, layer } = yield* setup();
      const long = "word ".repeat(16_000);
      faux.setResponses([fauxAssistantMessage("the summary")]);
      cli.setResponses([
        fauxAssistantMessage("first"),
        fauxAssistantMessage("second"),
        fauxAssistantMessage("third"),
        echoTranscript,
      ]);

      yield* Effect.gen(function* () {
        const service = yield* PiDurableService;
        const sessionId = yield* service.createSession({
          sessionModelOverride: "cli-faux/default",
        });
        yield* ask(sessionId, long);
        yield* ask(sessionId, long);
        yield* ask(sessionId, "short");
        const answer = yield* ask(sessionId, "last");

        expect(answer.text).toContain("the summary");
        expect(cli.getPendingResponseCount()).toBe(0);
      }).pipe(Effect.provide(layer));

      const toolResult = 'Result: {"threadId":"mixed-thread"}';
      const sawTool = {
        ...fauxAssistantMessage("CLI reply"),
        beansieToolContext: ["[beansie MCP tool t3_start]", toolResult].join("\n"),
      };
      cli.setResponses([sawTool]);
      faux.setResponses([fauxAssistantMessage("Native reply"), fauxAssistantMessage("Kept reply")]);

      const mixed = yield* Effect.gen(function* () {
        const service = yield* PiDurableService;
        const sessionId = yield* service.createSession({
          sessionModelOverride: "cli-faux/default",
        });
        yield* ask(sessionId, "Start a thread");
        yield* service.setModel(sessionId, "faux/small");
        yield* ask(sessionId, long);
        yield* ask(sessionId, long);
        yield* service.setModel(sessionId, "faux/large");
        return sessionId;
      }).pipe(Effect.provide(layer));

      let summaryInput = "";
      faux.setResponses([
        ({ messages }) => {
          summaryInput = messages.flatMap(messageText).join("\n");
          return fauxAssistantMessage("Summary includes mixed-thread");
        },
        echoTranscript,
      ]);
      yield* Effect.gen(function* () {
        const answer = yield* ask(mixed, "Which thread?");
        expect(summaryInput).toContain("<beansie_tool_log>");
        expect(summaryInput).toContain(toolResult);
        expect(summaryInput).toContain("Native reply");
        expect(answer.text).toContain("Summary includes mixed-thread");
      }).pipe(Effect.provide(layer));
    });

    await runScoped(Effect.scoped(program));
  });

  it("compacts CLI sessions with a CLI model when no native model is configured", async () => {
    const program = Effect.gen(function* () {
      const { faux, cli, layer } = yield* setup(undefined, "cli-faux/default");
      const long = "word ".repeat(16_000);
      cli.setResponses([
        fauxAssistantMessage("first"),
        fauxAssistantMessage("second"),
        fauxAssistantMessage("third"),
        fauxAssistantMessage("the CLI summary"),
        echoTranscript,
      ]);

      yield* Effect.gen(function* () {
        const service = yield* PiDurableService;
        const sessionId = yield* service.createSession({});
        yield* ask(sessionId, long);
        yield* ask(sessionId, long);
        yield* ask(sessionId, "short");
        const answer = yield* ask(sessionId, "last");

        expect(answer.text).toContain("the CLI summary");
        expect(cli.getPendingResponseCount()).toBe(0);
        expect(faux.state.callCount).toBe(0);
      }).pipe(Effect.provide(layer));
    });

    await runScoped(Effect.scoped(program));
  });
});
