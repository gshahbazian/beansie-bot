import { createServer } from "node:http";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { NodeHttpServer } from "@effect/platform-node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  Effect,
  Exit,
  Fiber,
  FiberSet,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, it } from "vitest";
import type { ChildProcessSpawner } from "effect/process";

import { BrowseService } from "../browse/client.ts";
import { SCREENSHOT, setupBrowse } from "../browse/testing.ts";
import {
  getBinding,
  handle,
  recoverTurns,
  runScoped,
  runVisibleCommand,
  setupDiscord,
  waitUntil,
} from "../discord/testing.ts";
import { ChannelSessions } from "../discord/sessions.ts";
import { DiscordTransport } from "../discord/transport.ts";
import { McpRouteLayer } from "../http-mcp.ts";
import { LoopbackGuardLayer } from "../http.ts";
import { MemoryStore } from "../memory/store.ts";
import { claudeCliProvider } from "../runtime/cli-providers/claude.ts";
import { PiDurableService, TurnEvent } from "../runtime/pi-durable.ts";
import { T3_NOT_CONFIGURED } from "../t3/client.ts";
import { PRIVATE_THREAD_SCHEDULES, SchedulerService } from "../watchers/scheduler.ts";
import { BeansieMcpService } from "./service.ts";
import type { DiscordChannel } from "../discord/transport.ts";

const HARNESS_TOOLS = [
  "browse_call",
  "browse_tools",
  "note_short_term",
  "schedule_job",
  "search_history",
  "t3_projects",
  "t3_send",
  "t3_show",
  "t3_start",
  "t3_stop",
];

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

const MOCK_CLAUDE = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const dir = dirname(process.argv[1]);
const args = process.argv.slice(2);
writeFileSync(join(dir, "prompt"), readFileSync(0, "utf8"));
appendFileSync(join(dir, "runs"), "x");
const plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8"));
const { url, headers } = JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers.beansie;
const authorization = headers.Authorization.replace("\${BEANSIE_MCP_TOKEN}", process.env.BEANSIE_MCP_TOKEN);
const mcpHeaders = { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" };
const post = (id, method, params) =>
  fetch(url, { method: "POST", headers: mcpHeaders, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
const results = [];
for (const [index, params] of plan.calls.entries()) {
  const response = await post(index + 1, "tools/call", params);
  results.push((await response.json()).result);
}
writeFileSync(join(dir, "results.json"), JSON.stringify(results));
if (plan.hang) {
  process.on("SIGTERM", () => {});
  setInterval(async () => {
    const response = await post(0, "tools/list", {});
    appendFileSync(join(dir, "statuses"), response.status + " ");
  }, 50);
} else {
  console.log(JSON.stringify({ type: "result", subtype: "success", result: plan.reply }));
  process.exitCode = plan.exitCode;
}
`;

const LARGE_IMAGE = Buffer.alloc(3 * 1024 * 1024, 1).toString("base64");

const McpResult = Schema.Struct({
  isError: Schema.optional(Schema.Boolean),
  content: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      text: Schema.optional(Schema.String),
      mimeType: Schema.optional(Schema.String),
    }),
  ),
});

const decodeResults = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(McpResult)));

const textOf = (result: typeof McpResult.Type) =>
  result.content.flatMap((block) => (block.text === undefined ? [] : [block.text])).join("\n");

const McpHttpLive = BeansieMcpService.layerServing.pipe(
  Layer.provideMerge(
    HttpRouter.serve(Layer.mergeAll(McpRouteLayer, LoopbackGuardLayer), {
      disableLogger: true,
      disableListenLog: true,
    }),
  ),
  Layer.provide(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 })),
);

const startServing = Layer.build(McpHttpLive).pipe(Effect.andThen(recoverTurns));

const openTurn = Effect.fnUntraced(function* () {
  const mcp = yield* BeansieMcpService;
  const scope = yield* Scope.make();
  const registered = yield* mcp
    .registerTurn({ conversationId: "1", submissionIds: ["1"] })
    .pipe(Scope.provide(scope));
  if (registered === undefined) {
    return yield* Effect.die("The MCP bridge is disabled");
  }
  const token = Redacted.value(registered.env.BEANSIE_MCP_TOKEN);
  const connect = Effect.promise(async () => {
    const client = new Client({ name: "mcp-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(registered.url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    return client;
  });
  return {
    url: registered.url,
    token,
    connect,
    close: Scope.close(scope, Exit.void),
    sawUnsafeToolCall: registered.sawUnsafeToolCall,
    readToolContext: registered.readToolContext,
  };
});

const fakeBrowse = (events: Array<string>) =>
  Layer.succeed(BrowseService, {
    getHealth: () => Effect.succeed({ status: "connected" }),
    listTools: () => Effect.succeed([]),
    callTool: ({ tool }) => {
      if (tool === "boom") {
        return Effect.die(new Error("boom"));
      }
      if (tool === "large") {
        return Effect.succeed([{ type: "image", data: LARGE_IMAGE, mimeType: "image/png" }]);
      }
      if (tool === "oversized") {
        return Effect.succeed([{ type: "text", text: "z".repeat(12_000) }]);
      }
      return Effect.sync(() => events.push(`start ${tool}`)).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.sync(() => events.push(`cancel ${tool}`))),
      );
    },
  });

const waitFor = <A, E, R>(read: Effect.Effect<A, E, R>, isReady: (value: A) => boolean) =>
  read.pipe(
    Effect.repeat({ until: isReady, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("10 seconds"),
  );

const call = (tool: string) => ({ name: "browse_call", arguments: { tool } });

interface Plan {
  readonly calls: ReadonlyArray<{ readonly name: string; readonly arguments: object }>;
  readonly reply: string;
  readonly exitCode?: number;
  readonly hang?: boolean;
}

const setupCli = Effect.fnUntraced(function* (
  browse: Parameters<typeof setupDiscord>[1] = BrowseService.layerDisabled,
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const binary = `${dir}/mock-claude.mjs`;
  yield* fs.writeFileString(binary, MOCK_CLAUDE);
  yield* fs.chmod(binary, 0o755);
  const setup = yield* setupDiscord({}, browse, BeansieMcpService.layer);
  const runFork = yield* FiberSet.makeRuntime<
    ChildProcessSpawner.ChildProcessSpawner,
    void,
    Error
  >();
  setup.models.setProvider(
    claudeCliProvider({ binary, defaultCwd: dir, runFork, onToolUse: () => {} }),
  );

  const plan = ({ exitCode = 0, ...rest }: Plan) =>
    fs.writeFileString(`${dir}/plan.json`, JSON.stringify({ ...rest, exitCode }));
  const results = fs.readFileString(`${dir}/results.json`).pipe(Effect.flatMap(decodeResults));
  const prompt = fs.readFileString(`${dir}/prompt`);
  const runs = fs.readFileString(`${dir}/runs`).pipe(Effect.orElseSucceed(() => ""));
  const statuses = fs.readFileString(`${dir}/statuses`).pipe(Effect.orElseSucceed(() => ""));

  const bindCli = Effect.fnUntraced(function* (channel: DiscordChannel) {
    const sessions = yield* ChannelSessions;
    yield* sessions.setModelOverride(channel, "cli-claude/default");
    const binding = yield* getBinding(channel);
    if (binding === undefined) {
      return yield* Effect.die("The channel was not bound");
    }
    return binding.sessionId;
  });

  const ask = Effect.fnUntraced(function* (channel: DiscordChannel, content: string) {
    const message = setup.discord.post(channel, content);
    yield* handle(message);
    return setup.discord.replyTo(message);
  });

  return { ...setup, plan, results, prompt, runs, statuses, bindCli, ask };
});

describe("BeansieMcpService", () => {
  it("serves authenticated stateless MCP with an origin guard, explicit 405s, and all harness tools", async () => {
    const program = Effect.gen(function* () {
      const { layer } = yield* setupDiscord(
        {},
        BrowseService.layerDisabled,
        BeansieMcpService.layer,
      );

      yield* Effect.gen(function* () {
        yield* startServing;
        const turn = yield* openTurn();
        expect(turn.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);
        const list = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
        const statusOf = (method: string, headers: Record<string, string>) =>
          Effect.promise(async () => {
            const body = method === "POST" ? list : undefined;
            const response = await fetch(turn.url, {
              method,
              headers: { ...MCP_HEADERS, ...headers },
              ...(body !== undefined && { body }),
            });
            return { status: response.status, allow: response.headers.get("allow") };
          });
        const bearer = { authorization: `Bearer ${turn.token}` };

        expect(yield* statusOf("POST", {})).toMatchObject({ status: 401 });
        expect(
          yield* statusOf("POST", { authorization: `Bearer ${"0".repeat(64)}` }),
        ).toMatchObject({ status: 401 });
        expect(
          yield* statusOf("POST", { ...bearer, origin: "https://evil.example" }),
        ).toMatchObject({ status: 403 });
        expect(yield* statusOf("GET", bearer)).toEqual({ status: 405, allow: "POST" });
        expect(yield* statusOf("DELETE", bearer)).toEqual({ status: 405, allow: "POST" });

        const client = yield* turn.connect;
        const { tools } = yield* Effect.promise(() => client.listTools());
        expect(tools.map(({ name }) => name).toSorted()).toEqual(HARNESS_TOOLS);

        yield* turn.close;
        expect(yield* statusOf("POST", bearer)).toMatchObject({ status: 401 });
        const afterClose = yield* Effect.promise(() =>
          client.listTools().then(() => "listed", String),
        );
        expect(afterClose).toContain("Unauthorized");
        yield* Effect.promise(() => client.close());
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);

  it("cancels blocked tool calls on /stop, notifications/cancelled, and disconnects, and never retries after an unsafe MCP call", async () => {
    const program = Effect.gen(function* () {
      const events: Array<string> = [];
      const isCancelled = (tool: string) => () => events.includes(`cancel ${tool}`);
      const cli = yield* setupCli(fakeBrowse(events));

      yield* Effect.gen(function* () {
        yield* startServing;

        const stopped = yield* openTurn();
        const stoppedClient = yield* stopped.connect;
        const pending = stoppedClient.callTool(call("stop"));
        yield* waitUntil(() => events.includes("start stop"));
        expect(stopped.sawUnsafeToolCall()).toBe(true);
        yield* stopped.close;
        yield* waitUntil(isCancelled("stop"));
        expect(yield* Effect.promise(() => pending)).toMatchObject({ isError: true });
        expect(stopped.readToolContext()).toContain("Error: [cancelled before a result]");

        const notified = yield* openTurn();
        const notifiedClient = yield* notified.connect;
        const controller = new AbortController();
        const aborted = notifiedClient
          .callTool(call("notify"), undefined, { signal: controller.signal })
          .catch(() => "aborted");
        yield* waitUntil(() => events.includes("start notify"));
        controller.abort("user cancelled");
        yield* waitUntil(isCancelled("notify"));
        expect(yield* Effect.promise(() => aborted)).toBe("aborted");
        expect(yield* Effect.promise(() => notifiedClient.callTool(call("boom")))).toEqual({
          isError: true,
          content: [{ type: "text", text: "browse_call failed unexpectedly." }],
        });

        const disconnected = yield* openTurn();
        const connection = new AbortController();
        const request = fetch(disconnected.url, {
          method: "POST",
          headers: { ...MCP_HEADERS, authorization: `Bearer ${disconnected.token}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 7,
            method: "tools/call",
            params: call("disconnect"),
          }),
          signal: connection.signal,
        }).catch(() => undefined);
        yield* waitUntil(() => events.includes("start disconnect"));
        connection.abort();
        yield* waitUntil(isCancelled("disconnect"));
        yield* Effect.promise(() => request);
        yield* Effect.promise(() => Promise.all([stoppedClient.close(), notifiedClient.close()]));
        yield* Effect.all([notified.close, disconnected.close]);

        const general = cli.discord.addChannel("general");
        yield* cli.bindCli(general);
        yield* cli.plan({
          calls: [
            { name: "note_short_term", arguments: { note: "Buy oat milk" } },
            call("large"),
            call("large"),
            call("large"),
          ],
          reply: "Noted.",
          exitCode: 1,
        });
        const reply = yield* cli.ask(general, "remember to buy oat milk");
        expect(reply?.content).toContain("not retried: Claude CLI exited with code 1");
        expect(reply?.files).toHaveLength(2);
        expect(yield* cli.runs).toBe("x");
        const memory = yield* Effect.flatMap(MemoryStore, (store) => store.snapshot);
        expect(memory.prompt["short-term.md"]).toContain("Buy oat milk");

        yield* cli.plan({
          calls: [{ name: "note_short_term", arguments: { note: "Call the vet" } }],
          reply: "",
          hang: true,
        });
        const running = cli.discord.post(general, "remember to call the vet");
        const stoppedTurn = yield* Effect.forkChild(handle(running));
        yield* waitFor(cli.statuses, (text) => text.includes("200"));
        expect((yield* runVisibleCommand(general, "stop")).reply).toBe("Stopped.");

        yield* cli.plan({ calls: [], reply: "I saved it." });
        expect((yield* cli.ask(general, "did you save it?"))?.content).toBe("I saved it.");
        const nextPrompt = yield* cli.prompt;
        expect(nextPrompt).toMatch(
          /<latest_user_message>\s*<beansie_tool_log>\s*\[beansie MCP tool note_short_term\]\s*Arguments: \{"note":"Call the vet"\}\s*Result: Saved to short-term memory\.\s*<\/beansie_tool_log>\s*did you save it\?/u,
        );
        yield* Fiber.join(stoppedTurn);
        yield* waitFor(cli.statuses, (text) => text.includes("401"));
      }).pipe(Effect.provide(cli.layer));
    });

    await runScoped(program);
  }, 30_000);

  it("scopes schedule_job, note_short_term, and t3_* to the CLI turn's channel like the native tools", async () => {
    const program = Effect.gen(function* () {
      const cli = yield* setupCli(fakeBrowse([]));
      const general = cli.discord.addChannel("general");
      const thread = cli.discord.addThread(general, { name: "planning" });
      const secret = cli.discord.addThread(general, { isPrivate: true });
      const native = cli.discord.addChannel("native");

      yield* Effect.gen(function* () {
        yield* startServing;
        const transport = yield* DiscordTransport;
        yield* Effect.flatMap(SchedulerService, (scheduler) =>
          scheduler.attachExecutor({
            fetchChannel: transport.fetchChannel,
            sendMessage: transport.sendMessage,
            execute: () => Effect.succeed("completed" as const),
          }),
        );
        cli.faux.setResponses([
          fauxAssistantMessage([fauxToolCall("t3_projects", {})], { stopReason: "toolUse" }),
          fauxAssistantMessage("no t3"),
        ]);
        yield* handle(cli.discord.post(native, "list t3 projects"));
        const nativeBinding = yield* getBinding(native);
        const nativeSession = yield* Effect.flatMap(PiDurableService, (pi) =>
          pi.getSession(nativeBinding?.sessionId ?? ""),
        );
        const nativeT3 = Option.getOrThrow(nativeSession).messages.flatMap(({ message }) =>
          message.role === "toolResult" ? [message] : [],
        );

        const sessionId = yield* cli.bindCli(thread);
        const browseCalls = Array.from({ length: 8 }, () => ({
          name: "browse_call",
          arguments: { tool: "oversized", arguments: { query: "a".repeat(2000) } },
        }));
        yield* cli.plan({
          calls: [
            ...browseCalls,
            {
              name: "schedule_job",
              arguments: {
                action: "add",
                name: "weekly",
                prompt: "Plan the week",
                scheduleKind: "cron",
                cronExpr: "0 9 * * 1",
              },
            },
            { name: "note_short_term", arguments: { note: "Weekly planning on Mondays" } },
            { name: "t3_projects", arguments: {} },
          ],
          reply: "Scheduled.",
        });
        expect((yield* cli.ask(thread, "schedule weekly planning"))?.content).toBe("Scheduled.");
        const [scheduled, noted, projects] = (yield* cli.results).slice(browseCalls.length);
        expect(scheduled?.isError).toBe(false);
        expect(textOf(scheduled ?? { content: [] })).toContain(`"channelId": "${general.id}"`);
        expect(noted).toMatchObject({ isError: false });
        expect(projects).toMatchObject({ isError: true, content: [{ text: T3_NOT_CONFIGURED }] });
        expect(nativeT3).toMatchObject([
          { toolName: "t3_projects", isError: true, content: projects?.content },
        ]);

        yield* cli.plan({ calls: [], reply: "The schedule is active." });
        expect((yield* cli.ask(thread, "what did you schedule?"))?.content).toBe(
          "The schedule is active.",
        );
        const replayedPrompt = yield* cli.prompt;
        const toolLog =
          /<beansie_tool_log>\n([^]*?)\n<\/beansie_tool_log>/u.exec(replayedPrompt)?.[1] ?? "";
        expect(toolLog.length).toBeLessThanOrEqual(8000);
        const detailsOmitted =
          browseCalls.length + 3 - (toolLog.match(/^Arguments:/gmu)?.length ?? 0);
        expect(toolLog).toContain(`[details omitted for ${detailsOmitted} beansie tool calls]`);
        expect(toolLog).not.toContain("more beansie tool calls omitted");
        expect(toolLog).toContain("[truncated]");
        expect(toolLog).not.toContain("a".repeat(500));
        expect(toolLog).not.toContain("z".repeat(1000));
        expect(toolLog.match(/\[beansie MCP tool \w+\]/gu)).toEqual([
          ...browseCalls.map(() => "[beansie MCP tool browse_call]"),
          "[beansie MCP tool schedule_job]",
          "[beansie MCP tool note_short_term]",
          "[beansie MCP tool t3_projects]",
        ]);
        const scheduleResult = textOf(scheduled ?? { content: [] });
        expect(replayedPrompt).toContain(`Result: ${scheduleResult}`);
        expect(replayedPrompt).toContain('Arguments: {"note":"Weekly planning on Mondays"}');
        expect(replayedPrompt).toContain(`Error: ${T3_NOT_CONFIGURED}`);

        const pi = yield* PiDurableService;
        const session = Option.getOrThrow(yield* pi.getSession(sessionId));
        const fork = yield* pi.forkSession(sessionId, session.messages.at(-1)?.entryId ?? "", {
          modelId: "faux/small",
        });
        cli.faux.setResponses([
          ({ messages }) => {
            const seesSchedule = messages.some(
              (message) =>
                message.role === "assistant" &&
                message.content.some(
                  (block) => block.type === "text" && block.text.includes(scheduleResult),
                ),
            );
            return fauxAssistantMessage(seesSchedule ? "I see the schedule." : "Which schedule?");
          },
        ]);
        const forkReply = yield* pi.sendMessage(fork, "which schedule?").pipe(Stream.runCollect);
        expect(forkReply.at(-1)).toMatchObject({ text: "I see the schedule." });

        yield* cli.bindCli(secret);
        yield* cli.plan({
          calls: [{ name: "schedule_job", arguments: { action: "list" } }],
          reply: "Cannot.",
        });
        yield* cli.ask(secret, "list schedules");
        expect(yield* cli.results).toEqual([
          { isError: true, content: [{ type: "text", text: PRIVATE_THREAD_SCHEDULES }] },
        ]);
      }).pipe(Effect.provide(cli.layer));
    });

    await runScoped(program);
  }, 30_000);

  it("delivers capped browse_call screenshots from CLI turns right before Completed and inline on Discord", async () => {
    const program = Effect.gen(function* () {
      const browse = yield* setupBrowse();
      const cli = yield* setupCli(browse.layer);
      const general = cli.discord.addChannel("general");

      yield* Effect.gen(function* () {
        yield* startServing;
        const sessionId = yield* cli.bindCli(general);
        const screenshot = { name: "browse_call", arguments: { tool: "screenshot" } };
        yield* cli.plan({
          calls: Array.from({ length: 5 }, () => screenshot),
          reply: "Here is the page.",
        });

        const pi = yield* PiDurableService;
        const events = yield* Stream.unwrap(pi.startTurn(sessionId, "look")).pipe(
          Stream.runCollect,
        );
        const completedAt = events.findIndex(TurnEvent.$is("Completed"));
        const delivered = events[completedAt - 1];
        expect(delivered !== undefined && TurnEvent.$is("ToolResult")(delivered)).toBe(true);
        expect(delivered).toMatchObject({
          name: "browse_call",
          images: Array.from({ length: 4 }, (_, index) => ({
            name: `screenshot-${index + 1}.png`,
            mimeType: "image/png",
          })),
        });

        const [first] = yield* cli.results;
        expect(first?.content.map(({ type, mimeType }) => ({ type, mimeType }))).toEqual([
          { type: "text", mimeType: undefined },
          { type: "text", mimeType: undefined },
          { type: "image", mimeType: "image/png" },
        ]);
        const saved = /Screenshot saved to (\S+)/u.exec(textOf(first ?? { content: [] }))?.[1];
        expect(saved).toContain(`${browse.dataDir}/artifacts/`);
        expect(Buffer.from(yield* browse.fs.readFile(saved ?? "")).equals(SCREENSHOT)).toBe(true);

        const reply = yield* cli.ask(general, "show me");
        expect(reply?.content).toBe("Here is the page.");
        expect(reply?.files).toHaveLength(4);
        expect(reply?.files[0]).toBeInstanceOf(Uint8Array);
        const replayedPrompt = yield* cli.prompt;
        expect(replayedPrompt).toContain("[image omitted]");
        expect(replayedPrompt).not.toContain(SCREENSHOT.toString("base64").slice(0, 100));

        yield* cli.plan({ calls: [screenshot], reply: "Again." });
        const replay = () => pi.startTurn(sessionId, "again", { requestId: "settled" });
        yield* Effect.scoped(replay());
        yield* waitFor(cli.runs, (runs) => runs.length === 3);
        yield* waitFor(pi.isSessionBusy(sessionId), (busy) => !busy);
        const settled = yield* Stream.unwrap(replay()).pipe(Stream.runCollect);
        expect(settled.slice(-2)).toMatchObject([
          { name: "browse_call", images: [{ name: "screenshot-1.png" }] },
          { text: "Again." },
        ]);
        const again = yield* Stream.unwrap(replay()).pipe(Stream.runCollect);
        expect(again.filter(TurnEvent.$is("ToolResult"))).toEqual([]);
      }).pipe(Effect.provide(cli.layer));
    });

    await runScoped(program);
  }, 30_000);
});
