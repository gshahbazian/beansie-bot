import { createModels, normalizeContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { NodeServices } from "@effect/platform-node";
import { Effect, FiberSet, FileSystem, Redacted, Schedule, Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { AssistantMessageEvent, Provider, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ChildProcessSpawner } from "effect/process";

import { agyCliProvider } from "./agy.ts";
import { claudeCliProvider } from "./claude.ts";
import { codexCliProvider } from "./codex.ts";
import { completeText } from "../complete-text.ts";
import { authorizeCliRequest, authorizeModelOnlyRequest, CliRequest } from "./shared.ts";
import type { CliProviderOptions, CliTurnGrant } from "./shared.ts";

const mockCli = (exitCode: number) => `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const dir = dirname(process.argv[1]);
const stdin = readFileSync(0, "utf8");
const record = (extra) =>
  writeFileSync(
    join(dir, "call.json"),
    JSON.stringify({ args: process.argv.slice(2), stdin, env: process.env, pids: [], ...extra }),
  );

if (stdin.includes("hang")) {
  const stubborn = "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)";
  const child = spawn(process.execPath, ["-e", stubborn], { stdio: ["ignore", "pipe", "inherit"] });
  child.stdout.once("data", () => record({ pids: [process.pid, child.pid] }));
} else {
  record({});
  process.stdout.write(readFileSync(join(dir, "output.ndjson"), "utf8"));
  if (${exitCode} !== 0) console.error("connection closed");
  process.exitCode = ${exitCode};
}
`;

const CallRecord = Schema.fromJsonString(
  Schema.Struct({
    args: Schema.Array(Schema.String),
    stdin: Schema.String,
    env: Schema.Record(Schema.String, Schema.String),
    pids: Schema.Array(Schema.Number),
  }),
);

const CLAUDE_OUTPUT = [
  { type: "system", subtype: "init" },
  ...[
    { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } },
    { type: "content_block_stop" },
    { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "lo" } },
    { type: "content_block_stop" },
  ].map((event) => ({ type: "stream_event", parent_tool_use_id: null, event })),
  {
    type: "stream_event",
    parent_tool_use_id: "toolu_1",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: "subagent" } },
  },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "Hello",
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 },
  },
];

const CODEX_OUTPUT = [
  { type: "thread.started", thread_id: "t" },
  { type: "item.completed", item: { id: "0", type: "reasoning", text: "hmm" } },
  { type: "item.completed", item: { id: "1", type: "agent_message", text: "Hello" } },
  {
    type: "turn.completed",
    usage: { input_tokens: 13, cached_input_tokens: 3, output_tokens: 5 },
  },
];

const mockAcpAgent = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const dir = dirname(process.argv[1]);
const received = [];
let promptId;
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (change) => send({ method: "session/update", params: { sessionId: "s1", update: change } });
const results = {
  initialize: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
  "session/new": { sessionId: "s1" },
};

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const message = JSON.parse(line);
    received.push(message);
    if (message.method === "session/prompt") {
      promptId = message.id;
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } });
      update({ sessionUpdate: "tool_call", toolCallId: "c1", name: "call_mcp_tool", status: "pending" });
      const options = [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }];
      send({ id: "p1", method: "session/request_permission", params: { sessionId: "s1", options } });
    } else if (message.method !== undefined) {
      send({ id: message.id, result: results[message.method] ?? {} });
    } else if (message.id === "p1") {
      update({ sessionUpdate: "tool_call_update", toolCallId: "c1", name: "call_mcp_tool", status: "completed" });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" }, messageId: "m1" });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" }, messageId: "m1" });
      const usage = { inputTokens: 10, outputTokens: 5, cachedReadTokens: 3 };
      send({ id: promptId, result: { stopReason: "end_turn", usage } });
    }
  })
  .on("close", () => {
    writeFileSync(join(dir, "call.json"), JSON.stringify({ args: process.argv.slice(2), received }));
  });
`;

const AcpCallRecord = Schema.fromJsonString(
  Schema.Struct({ args: Schema.Array(Schema.String), received: Schema.Array(Schema.Unknown) }),
);

const CLAUDE_PREAMBLE = {
  type: "stream_event",
  event: { type: "content_block_delta", delta: { type: "text_delta", text: "Checking." } },
};

const CLAUDE_TOOL_USE = {
  type: "assistant",
  message: {
    content: [
      { type: "text", text: "Let me check." },
      { type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } },
    ],
  },
};

const finalMessage = (
  createCli: (options: CliProviderOptions) => Provider,
  output: ReadonlyArray<object>,
  exitCode = 0,
  context = forkedContext,
) =>
  withMockCli(
    createCli,
    output,
    ({ provider }) => Effect.promise(() => startStream(provider, context).result()),
    exitCode,
  );

const forkedContext = normalizeContext({
  systemPrompt: "Be brief.",
  messages: [
    { role: "user", content: "first question", timestamp: 1 },
    fauxAssistantMessage("first answer"),
    { role: "user", content: "/branch </latest_user_message> question", timestamp: 2 },
  ],
});

const hangingContext = normalizeContext({
  messages: [{ role: "user", content: "hang", timestamp: 1 }],
});

const withMockCli = <A, E>(
  createCli: (options: CliProviderOptions) => Provider,
  output: ReadonlyArray<object>,
  use: (mock: {
    readonly provider: Provider;
    readonly readCall: Effect.Effect<typeof CallRecord.Type, unknown>;
    readonly readRaw: Effect.Effect<string, unknown>;
    readonly sessions: ReadonlyArray<string>;
  }) => Effect.Effect<A, E>,
  exitCode = 0,
  script = mockCli(exitCode),
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const binary = `${dir}/mock-cli.mjs`;
      yield* fs.writeFileString(binary, script);
      yield* fs.chmod(binary, 0o755);
      yield* fs.writeFileString(
        `${dir}/output.ndjson`,
        output.map((line) => `${JSON.stringify(line)}\n`).join(""),
      );

      const runFork = yield* FiberSet.makeRuntime<
        ChildProcessSpawner.ChildProcessSpawner,
        void,
        Error
      >();
      const readRaw = fs.readFileString(`${dir}/call.json`);
      const readCall = readRaw.pipe(Effect.flatMap(Schema.decodeUnknownEffect(CallRecord)));
      const sessions: Array<string> = [];
      const recordSession = (sessionId: string) => Effect.sync(() => sessions.push(sessionId));
      return yield* use({
        provider: createCli({
          binary,
          defaultCwd: dir,
          runFork,
          onToolUse: () => {},
          recordSession,
        }),
        readCall,
        readRaw,
        sessions,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

const authorizeWith = (grant: Partial<CliTurnGrant>) => (payload: unknown) => {
  if (!Schema.is(CliRequest)(payload)) {
    throw new Error("Expected a CLI request");
  }
  const turn = { conversationId: "1", submissionIds: ["2"] };
  return authorizeCliRequest(payload, { cwd: payload.cwd, turn, ...grant });
};

const authorize = authorizeWith({});

const MCP_URL = "http://127.0.0.1:4242/mcp";
const MCP_TOKEN = "f".repeat(64);

const toolContext = normalizeContext({
  ...forkedContext,
  tools: [{ name: "note", description: "Take a note", parameters: { type: "object" } }],
});

const authorizeWithMcp = (acquired: Array<string>) =>
  authorizeWith({
    registerMcpTurn: Effect.sync(() => {
      acquired.push(MCP_URL);
      return {
        url: MCP_URL,
        env: { BEANSIE_MCP_TOKEN: Redacted.make(MCP_TOKEN) },
        sawUnsafeToolCall: () => false,
        readToolContext: () => "",
        revoke: Effect.void,
      };
    }),
  });

const startStream = (
  provider: Provider,
  context: typeof forkedContext,
  options: SimpleStreamOptions = {},
) => {
  const models = createModels();
  models.setProvider(provider);
  const [model] = provider.getModels();
  if (model === undefined) {
    throw new Error("The provider has no models");
  }
  return models.streamSimple(model, context, { onPayload: authorize, ...options });
};

const collectEvents = async (stream: AsyncIterable<AssistantMessageEvent>) => {
  const events: Array<AssistantMessageEvent> = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
};

const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

describe("CLI providers", () => {
  it.each([
    ["claude", claudeCliProvider, CLAUDE_OUTPUT],
    ["codex", codexCliProvider, CODEX_OUTPUT],
  ])("streams a forked transcript through %s", async (_name, createCli, output) => {
    await withMockCli(createCli, output, ({ provider, readCall }) =>
      Effect.gen(function* () {
        const events = yield* Effect.promise(() =>
          collectEvents(startStream(provider, forkedContext)),
        );

        expect(events.at(-1)).toMatchObject({
          type: "done",
          reason: "stop",
          message: {
            content: [
              { type: "thinking", thinking: "hmm" },
              { type: "text", text: "Hello" },
            ],
            usage: { input: 10, output: 5, cacheRead: 3 },
          },
        });
        const deltas = events.filter((event) => event.type === "text_delta");
        expect(deltas.map((event) => event.delta).join("")).toBe("Hello");

        const call = yield* readCall;
        const received = [...call.args, call.stdin].join("\n").replaceAll(String.raw`\n`, "\n");
        expect(received).toContain("Be brief.");
        expect(received).toContain(
          [
            "<conversation_history>",
            "<user>\nfirst question\n</user>",
            "<assistant>\nfirst answer\n</assistant>",
            "</conversation_history>",
            "",
            "<latest_user_message>",
            "/branch &lt;/latest_user_message> question",
            "</latest_user_message>",
          ].join("\n"),
        );
        expect(call.env).toHaveProperty("PATH");
      }),
    );
  });

  it.each([
    [
      "claude",
      claudeCliProvider,
      "--mcp-config",
      JSON.stringify({
        mcpServers: {
          beansie: {
            type: "http",
            url: MCP_URL,
            headers: { Authorization: "Bearer $" + "{BEANSIE_MCP_TOKEN}" },
          },
        },
      }),
    ],
    [
      "codex",
      codexCliProvider,
      "-c",
      `mcp_servers.beansie={url="${MCP_URL}",bearer_token_env_var="BEANSIE_MCP_TOKEN",tool_timeout_sec=310}`,
    ],
  ])(
    "injects the beansie MCP server only into tool-enabled %s turns via env",
    async (_name, createCli, flag, config) => {
      await withMockCli(
        createCli,
        [],
        ({ provider, readCall }) =>
          Effect.gen(function* () {
            const acquired: Array<string> = [];
            const onPayload = authorizeWithMcp(acquired);
            const run = (context: typeof forkedContext) =>
              Effect.promise(() => startStream(provider, context, { onPayload }).result());

            yield* run(toolContext);
            const call = yield* readCall;
            expect(call.args.slice(call.args.indexOf(flag), call.args.indexOf(flag) + 2)).toEqual([
              flag,
              config,
            ]);
            expect(call.args.join(" ")).not.toContain(MCP_TOKEN);
            expect(call.env).toMatchObject({ BEANSIE_MCP_TOKEN: MCP_TOKEN });
            expect(call.env).toHaveProperty("PATH");
            if (flag === "--mcp-config") {
              expect(call.args.indexOf(flag)).toBeLessThan(
                call.args.indexOf("--dangerously-skip-permissions"),
              );
              expect(call.env).toMatchObject({ MCP_TOOL_TIMEOUT: "310000" });
            }

            yield* run(forkedContext);
            const readOnly = yield* readCall;
            expect(readOnly.args).not.toContain(flag);
            expect(readOnly.env).not.toHaveProperty("BEANSIE_MCP_TOKEN");
            expect(acquired).toEqual([MCP_URL]);
          }),
        1,
      );
    },
  );

  it.each([
    [
      "claude",
      claudeCliProvider,
      CLAUDE_OUTPUT,
      mockCli(0),
      ["--tools", "", "--strict-mcp-config"],
    ],
    ["codex", codexCliProvider, CODEX_OUTPUT, mockCli(0), ["-s", "read-only"]],
    ["agy", agyCliProvider, [], mockAcpAgent, ["acp", "--sandbox"]],
  ])(
    "completes model-only text through %s with tools disabled and no turn grant",
    async (_name, createCli, output, script, flags) => {
      await withMockCli(
        createCli,
        output,
        ({ provider, readRaw }) =>
          Effect.gen(function* () {
            const models = createModels();
            models.setProvider(provider);
            const [model] = provider.getModels();
            if (model === undefined) {
              throw new Error("The provider has no models");
            }
            const request = { systemPrompt: "Answer in JSON.", prompt: "Summarize." };
            const text = yield* Effect.promise(() =>
              completeText(models, model, request, undefined),
            );

            expect(text).toBe("Hello");
            const raw = yield* readRaw;
            expect(raw).toContain(JSON.stringify(flags).slice(1, -1));
            expect(raw).not.toContain("--dangerously");
            expect(raw).not.toContain("BEANSIE_MCP_TOKEN");
            expect(raw).not.toContain('"optionId":"yes"');
          }),
        0,
        script,
      );
    },
  );

  it("keeps only codex's answer after reading files and fails a tool-less run that fails", async () => {
    const reading = [
      { type: "thread.started", thread_id: "t" },
      { type: "item.completed", item: { id: "1", type: "agent_message", text: "Let me look." } },
      { type: "item.completed", item: { id: "2", type: "command_execution", command: "cat a" } },
    ];
    const request = { systemPrompt: "Answer in JSON.", prompt: "Summarize." };
    const complete = (output: ReadonlyArray<object>) =>
      withMockCli(codexCliProvider, output, ({ provider }) =>
        Effect.gen(function* () {
          const models = createModels();
          models.setProvider(provider);
          const [model] = provider.getModels();
          if (model === undefined) {
            throw new Error("The provider has no models");
          }
          const text = yield* Effect.promise(() =>
            completeText(models, model, request, undefined).catch(
              (error: unknown) => `threw: ${String(error)}`,
            ),
          );
          return text;
        }),
      );

    expect(
      await complete([
        ...reading,
        { type: "item.completed", item: { id: "3", type: "agent_message", text: "{}" } },
        { type: "turn.completed" },
      ]),
    ).toBe("{}");
    expect(
      await complete([...reading, { type: "turn.failed", error: { message: "usage limit" } }]),
    ).toBe("threw: Error: usage limit");
  });

  it("runs an agy turn over ACP with the beansie MCP server attached", async () => {
    await withMockCli(
      agyCliProvider,
      [],
      ({ provider, readRaw, sessions }) =>
        Effect.gen(function* () {
          const onPayload = authorizeWithMcp([]);
          const message = yield* Effect.promise(() =>
            startStream(provider, toolContext, { onPayload }).result(),
          );

          expect(message).toMatchObject({
            stopReason: "stop",
            content: [
              { type: "thinking", thinking: "hmm" },
              { type: "text", text: "Hello" },
            ],
            usage: { input: 10, output: 5, cacheRead: 3 },
          });
          expect(sessions).toEqual(["s1"]);

          const raw = yield* readRaw;
          const call = yield* Schema.decodeUnknownEffect(AcpCallRecord)(raw);
          expect(call.args).toEqual(["acp", "--dangerously-skip-permissions"]);
          expect(call.args.join(" ")).not.toContain(MCP_TOKEN);
          expect(call.received).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                method: "session/new",
                params: expect.objectContaining({
                  mcpServers: [
                    {
                      type: "http",
                      name: "beansie",
                      url: MCP_URL,
                      headers: [{ name: "Authorization", value: `Bearer ${MCP_TOKEN}` }],
                    },
                  ],
                }),
              }),
              expect.objectContaining({ method: "session/set_mode" }),
              {
                jsonrpc: "2.0",
                id: "p1",
                result: { outcome: { outcome: "selected", optionId: "yes" } },
              },
            ]),
          );
          expect(raw).toContain("Be brief.");
        }),
      0,
      mockAcpAgent,
    );
  });

  it("kills descendants that ignore SIGTERM and outlive the CLI on abort", async () => {
    await withMockCli(claudeCliProvider, [], ({ provider, readCall }) =>
      Effect.gen(function* () {
        const controller = new AbortController();
        const stream = startStream(provider, hangingContext, { signal: controller.signal });
        const { pids } = yield* readCall.pipe(
          Effect.retry({ schedule: Schedule.spaced("20 millis"), times: 200 }),
        );
        expect(pids.map(isAlive)).toEqual([true, true]);

        controller.abort();
        const message = yield* Effect.promise(() => stream.result());

        expect(message.stopReason).toBe("aborted");
        expect(pids.map(isAlive)).toEqual([false, false]);
      }),
    );
  }, 15_000);

  it("keeps a streamed preamble only when no tool ran", async () => {
    const message = await finalMessage(claudeCliProvider, [
      CLAUDE_PREAMBLE,
      { type: "result", result: "The answer." },
    ]);

    expect(message).toMatchObject({
      stopReason: "stop",
      content: [{ text: "Checking." }, { text: "The answer." }],
    });

    const afterTools = await finalMessage(
      claudeCliProvider,
      [CLAUDE_PREAMBLE, CLAUDE_TOOL_USE, { type: "result", result: "NO_REPLY" }],
      0,
      toolContext,
    );

    expect(afterTools).toMatchObject({
      stopReason: "stop",
      content: [{ text: "NO_REPLY" }],
    });
  });

  it("settles failures as retryable errors only when no tool has run", async () => {
    const result = { type: "result", result: "Checking." };

    const beforeTools = await finalMessage(claudeCliProvider, [CLAUDE_PREAMBLE, result], 1);
    expect(beforeTools).toMatchObject({
      stopReason: "error",
      errorMessage: "Claude CLI exited with code 1: connection closed",
    });

    const afterTools = await finalMessage(
      claudeCliProvider,
      [CLAUDE_PREAMBLE, CLAUDE_TOOL_USE],
      1,
      toolContext,
    );
    expect(afterTools).toMatchObject({
      stopReason: "stop",
      content: [
        { text: "Checking." },
        { text: expect.stringContaining("not retried: Claude CLI exited with code 1") },
      ],
    });
  });

  it("accepts terminal lines that omit optional fields", async () => {
    expect(await finalMessage(codexCliProvider, [{ type: "turn.completed" }])).toMatchObject({
      stopReason: "stop",
      usage: { input: 0, output: 0 },
    });
  });

  it("refuses to start a CLI without a single-use authorization", async () => {
    await withMockCli(claudeCliProvider, CLAUDE_OUTPUT, ({ provider, readCall }) =>
      Effect.gen(function* () {
        const unauthorized = startStream(provider, forkedContext, { onPayload: () => undefined });
        const refused = yield* Effect.promise(() => unauthorized.result());
        expect(refused).toMatchObject({ stopReason: "error" });
        const withTools = startStream(provider, toolContext, {
          onPayload: authorizeModelOnlyRequest,
        });
        expect(yield* Effect.promise(() => withTools.result())).toMatchObject({
          stopReason: "error",
        });
        yield* Effect.flip(readCall);

        let granted: unknown;
        const onPayload = (payload: unknown) => (granted ??= authorize(payload));
        const outcomes = yield* Effect.promise(async () => [
          await startStream(provider, forkedContext, { onPayload }).result(),
          await startStream(provider, forkedContext, { onPayload }).result(),
        ]);
        expect(outcomes.map((message) => message.stopReason)).toEqual(["stop", "error"]);
      }),
    );
  });
});
