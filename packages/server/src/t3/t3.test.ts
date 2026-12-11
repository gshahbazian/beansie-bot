import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { Effect, Fiber, Option, Redacted, Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import type { Message } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";

import {
  echoPrompts,
  recoverTurns,
  getBinding,
  handle,
  longAnswer,
  runAutocomplete,
  runScoped,
  runVisibleCommand,
  setupDiscord,
  waitUntil,
} from "../discord/testing.ts";
import { PiDurableService } from "../runtime/pi-durable.ts";
import { T3_NOT_CONFIGURED, T3CodeService } from "./client.ts";

const TOKEN = "t3-secret";
const URL_PREFIX = "https://app.t3.codes/threads/env-1";

interface ToolCall {
  readonly name: string;
  readonly args: unknown;
}

const PROJECTS = [
  { id: "p-beansie", title: "beansie-bot", workspaceRoot: "/repo/beansie-bot", scripts: [] },
  { id: "p-dusty", title: "dusty", workspaceRoot: "/repo/dusty", scripts: [] },
  { id: "p-dusty-2", title: "dusty", workspaceRoot: "/forks/dusty", scripts: [] },
];

const DEEP_LINK_TITLE = "Deep link";

const threadLink = (title: string, threadId: string) =>
  title === DEEP_LINK_TITLE
    ? `<t3-thread://v2/env-1/${threadId}>`
    : `[${title}](${URL_PREFIX}/${threadId})`;

const ArgFields = Schema.Struct({
  threadId: Schema.optional(Schema.String),
  projectId: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  clientRequestId: Schema.optional(Schema.String),
});

const decodeArgs = Schema.decodeUnknownSync(ArgFields);

const respond = (name: string, rawArgs: unknown, launched: Map<string, string>) => {
  const args = decodeArgs(rawArgs);
  const threadId = args.threadId ?? "thread-1";
  if (name === "t3_project_list") {
    return { projects: PROJECTS, nextCursor: null };
  }
  if (name === "t3_thread_read" && threadId === "bad-params") {
    throw new McpError(ErrorCode.InvalidParams, `Unknown thread ${threadId}`);
  }
  if (name === "t3_thread_launch") {
    const requestId = args.clientRequestId ?? randomUUID();
    const launchedId = launched.get(requestId) ?? `thread-${launched.size + 1}`;
    launched.set(requestId, launchedId);
    return {
      threadId: launchedId,
      projectId: args.projectId,
      link: threadLink(args.title ?? "", launchedId),
      runId: "run-1",
      status: "running",
    };
  }
  if (name === "t3_thread_send") {
    return {
      threadId,
      link: threadLink("Fix", threadId),
      messageId: "m-1",
      runId: "run-2",
      status: "running",
      delivery: "queued",
    };
  }
  if (name === "t3_thread_interrupt") {
    return { threadId, runId: "run-2", status: "interrupted" };
  }
  return {
    thread: {
      threadId,
      title: "Fix the flaky test",
      link: threadLink("Fix the flaky test", threadId),
      status: "running",
      activeRunId: "run-2",
      branch: "gabe/fix-flaky",
      worktreePath: "/repo/.worktrees/fix-flaky",
      pendingRequestCount: 0,
      updatedAt: "2026-12-09T10:00:00.000Z",
      pinned: false,
    },
    items: [
      {
        position: 9,
        type: "assistant_message",
        createdBy: "agent",
        runId: "run-2",
        text: "On it.",
        textTruncated: false,
      },
      {
        position: 3,
        type: "user_message",
        createdBy: "user",
        runId: "run-2",
        text: "Fix it",
        textTruncated: false,
      },
      { position: 5, type: "tool_call", createdBy: "agent", runId: "run-2", text: "ls" },
    ],
    hasMore: false,
  };
};

class MockT3 {
  readonly calls: Array<ToolCall> = [];
  readonly authHeaders: Array<string | undefined> = [];
  readonly launched = new Map<string, string>();
  sessionsStarted = 0;
  dropNextLaunchReply = false;
  dropNextLaunchSse = false;
  returnNullStructured = false;
  #activeResponse: ServerResponse | undefined;
  port = 0;
  #http: HttpServer | undefined;

  get url() {
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  readonly #handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    transports: Map<string, StreamableHTTPServerTransport>,
  ) => {
    this.authHeaders.push(req.headers.authorization);
    const sessionId = req.headers["mcp-session-id"];
    if (typeof sessionId === "string") {
      const existing = transports.get(sessionId);
      if (existing === undefined) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32_001, message: "Session not found" },
            id: null,
          }),
        );
        return;
      }
      if (this.returnNullStructured && req.method === "POST") {
        this.returnNullStructured = false;
        const chunks: Array<Buffer> = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        }
        const parsed = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({ id: Schema.Union([Schema.String, Schema.Number]) }),
          ),
        )(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sessionId });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: {
              content: [
                { type: "text", text: JSON.stringify({ projects: PROJECTS, nextCursor: null }) },
              ],
              structuredContent: null,
            },
          }),
        );
        return;
      }
      if (this.dropNextLaunchSse && req.method === "POST") {
        this.dropNextLaunchSse = false;
        const chunks: Array<Buffer> = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        }
        const parsed = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({
              params: Schema.Struct({ name: Schema.String, arguments: Schema.Unknown }),
            }),
          ),
        )(Buffer.concat(chunks).toString("utf8"));
        this.calls.push({ name: parsed.params.name, args: parsed.params.arguments });
        respond(parsed.params.name, parsed.params.arguments, this.launched);
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": sessionId });
        res.flushHeaders();
        setTimeout(() => res.socket?.destroy(), 10);
        return;
      }
      this.#activeResponse = res;
      await existing.handleRequest(req, res);
      return;
    }
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      enableJsonResponse: true,
      onsessioninitialized: (id) => {
        this.sessionsStarted += 1;
        transports.set(id, transport);
      },
    });
    const mcp = new Server({ name: "mock-t3", version: "1.0.0" }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(CallToolRequestSchema, (request) => {
      const args = request.params.arguments ?? {};
      this.calls.push({ name: request.params.name, args });
      const payload = respond(request.params.name, args, this.launched);
      if (request.params.name === "t3_thread_launch" && this.dropNextLaunchReply) {
        this.dropNextLaunchReply = false;
        this.#activeResponse?.socket?.destroy();
      }
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  };

  readonly start = Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        const transports = new Map<string, StreamableHTTPServerTransport>();
        const http = createServer((req, res) => {
          void this.#handle(req, res, transports);
        });
        http.listen(this.port, "127.0.0.1", () => {
          const address = http.address();
          this.port = typeof address === "object" && address !== null ? address.port : 0;
          resolve();
        });
        this.#http = http;
      }),
  );

  readonly stop = Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        const http = this.#http;
        if (http === undefined) {
          resolve();
          return;
        }
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  );
}

const startMockT3 = Effect.acquireRelease(
  Effect.sync(() => new MockT3()).pipe(Effect.tap((mock) => mock.start)),
  (mock) => mock.stop,
);

const lastToolResult = (messages: ReadonlyArray<Message>) => {
  const result = messages.findLast((message) => message.role === "toolResult");
  if (result?.role !== "toolResult") {
    return "";
  }
  return result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
};

const StartedTool = Schema.fromJsonString(Schema.Struct({ link: Schema.String }));

const reportStart: FauxResponseFactory = ({ messages }) => {
  const { link } = Schema.decodeUnknownSync(StartedTool)(lastToolResult(messages));
  return fauxAssistantMessage(`Started ${link}`);
};

const mentionedThreadIds = (text: string) => text.match(/threadId: thread-\d+/gu);

describe("T3CodeService", () => {
  it("calls T3 Code's MCP tools with auth, validates launches, and reconnects after a restart", async () => {
    const program = Effect.gen(function* () {
      const mock = yield* startMockT3;
      const layer = T3CodeService.layerWith({
        mcpUrl: mock.url,
        mcpToken: Redacted.make(TOKEN),
      });

      yield* Effect.gen(function* () {
        const t3 = yield* T3CodeService;
        expect(yield* t3.listProjects({ limit: 100 })).toEqual({
          projects: [
            { projectId: "p-beansie", name: "beansie-bot", path: "/repo/beansie-bot" },
            { projectId: "p-dusty", name: "dusty", path: "/repo/dusty" },
            { projectId: "p-dusty-2", name: "dusty", path: "/forks/dusty" },
          ],
          nextCursor: null,
        });

        expect(
          yield* t3.launchThread({
            projectId: "p-beansie",
            title: "Fix the flaky test",
            message: "-v fix the flaky test",
            worktree: "origin/main",
            branch: "gabe/fix-flaky",
          }),
        ).toEqual({
          threadId: "thread-1",
          title: "Fix the flaky test",
          link: `${URL_PREFIX}/thread-1`,
        });
        const launch = mock.calls.at(-1);
        expect(launch?.args).toEqual({
          projectId: "p-beansie",
          title: "Fix the flaky test",
          message: "-v fix the flaky test",
          clientRequestId: expect.any(String),
          workspaceStrategy: {
            type: "worktree",
            baseRef: "origin/main",
            branch: "gabe/fix-flaky",
            startFromOrigin: true,
          },
        });

        const callsBefore = mock.calls.length;
        const conflict = yield* Effect.flip(
          t3.launchThread({ scratch: true, projectId: "p-beansie", title: "x", message: "y" }),
        );
        expect(conflict.message).toContain("scratch cannot be combined");
        expect(mock.calls).toHaveLength(callsBefore);

        expect(
          yield* t3.sendThread({ threadId: "thread-1", message: "keep going", mode: "queue" }),
        ).toEqual({
          threadId: "thread-1",
          runId: "run-2",
          status: "running",
          delivery: "queued",
        });
        const view = yield* t3.readThread({ threadId: "thread-1" });
        expect(view.thread).toMatchObject({
          link: `${URL_PREFIX}/thread-1`,
          branch: "gabe/fix-flaky",
        });
        expect(view.messages.map(({ role, text }) => `${role}: ${text}`)).toEqual([
          "user: Fix it",
          "assistant: On it.",
        ]);
        expect(yield* t3.interruptThread({ threadId: "thread-1", reason: "user asked" })).toEqual({
          threadId: "thread-1",
          runId: "run-2",
          status: "interrupted",
        });
        expect(mock.calls.slice(-3).map(({ name, args }) => [name, args])).toEqual([
          [
            "t3_thread_send",
            {
              threadId: "thread-1",
              message: "keep going",
              mode: "queue",
              clientRequestId: expect.any(String),
            },
          ],
          [
            "t3_thread_read",
            { threadId: "thread-1", view: "messages", limit: 10, maxCharsPerItem: 4000 },
          ],
          [
            "t3_thread_interrupt",
            { threadId: "thread-1", reason: "user asked", clientRequestId: expect.any(String) },
          ],
        ]);

        const badParams = yield* Effect.flip(t3.readThread({ threadId: "bad-params" }));
        expect(badParams).toMatchObject({ reason: "tool_failed" });
        expect(badParams.message).toContain("Unknown thread bad-params");
        mock.returnNullStructured = true;
        expect((yield* t3.listProjects()).projects).toHaveLength(3);
        yield* t3.readThread({ threadId: "thread-1" });
        expect(mock.sessionsStarted).toBe(1);

        yield* mock.stop;
        yield* mock.start;
        expect((yield* t3.listProjects()).projects).toHaveLength(3);
        expect(mock.sessionsStarted).toBe(2);

        mock.dropNextLaunchReply = true;
        const retried = yield* t3.launchThread({
          projectId: "p-beansie",
          title: "Retry me",
          message: "go",
        });
        const [lost, retry] = mock.calls
          .filter(({ name }) => name === "t3_thread_launch")
          .slice(-2)
          .map(({ args }) => decodeArgs(args).clientRequestId);
        expect(lost).toEqual(expect.any(String));
        expect(retry).toBe(lost);
        expect(retried.threadId).toBe("thread-2");
        expect(mock.launched.size).toBe(2);
        expect(mock.sessionsStarted).toBe(3);

        mock.dropNextLaunchSse = true;
        const sseRetried = yield* t3.launchThread({
          projectId: "p-beansie",
          title: "Retry SSE",
          message: "go",
        });
        const [sseLost, sseRetry] = mock.calls
          .filter(({ name }) => name === "t3_thread_launch")
          .slice(-2)
          .map(({ args }) => decodeArgs(args).clientRequestId);
        expect(sseLost).toEqual(expect.any(String));
        expect(sseRetry).toBe(sseLost);
        expect(sseRetried.threadId).toBe("thread-3");
        expect(mock.launched.size).toBe(3);
        expect(mock.sessionsStarted).toBe(4);
        expect(new Set(mock.authHeaders)).toEqual(new Set([`Bearer ${TOKEN}`]));
      }).pipe(Effect.provide(layer));

      const disabled = yield* Effect.flip(
        T3CodeService.use((t3) => t3.listProjects()).pipe(
          Effect.provide(T3CodeService.layerWith({ mcpUrl: undefined })),
        ),
      );
      expect(disabled).toMatchObject({ reason: "disabled" });
      expect(disabled.message).toContain("T3_MCP_URL");
    });

    await runScoped(program);
  }, 20_000);

  it("starts T3 threads from an agent turn and from /t3 start, with /t3 projects kept private", async () => {
    const program = Effect.gen(function* () {
      const mock = yield* startMockT3;
      const { discord, faux, layer } = yield* setupDiscord({
        T3_MCP_URL: mock.url,
        T3_MCP_TOKEN: TOKEN,
      });
      const general = discord.addChannel("general");
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("t3_start", {
              projectId: "p-beansie",
              title: "Fix the flaky test",
              message: "fix the flaky test",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        reportStart,
      ]);

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        const ask = discord.post(general, "hand the flaky test to T3");
        yield* handle(ask);
        expect(discord.replyTo(ask)?.content).toBe(`Started ${URL_PREFIX}/thread-1`);

        expect(yield* runAutocomplete("t3", "project", "DUST")).toEqual([
          { name: "dusty · /repo/dusty", value: "p-dusty" },
          { name: "dusty · /forks/dusty", value: "p-dusty-2" },
        ]);

        const started = yield* runVisibleCommand(general, "t3 start", {
          message: "\n  Fix the   flaky test\nIt fails on CI.",
          project: "beansie-bot",
          worktree: "origin/main",
          branch: "gabe/fix-flaky",
        });
        expect(started).toEqual({
          ephemeral: false,
          reply: [
            `🚀 Started T3 thread [Fix the flaky test](<${URL_PREFIX}/thread-2>)`,
            "**Branch:** `gabe/fix-flaky`",
            "**Thread:** `thread-2`",
          ].join("\n"),
        });
        expect(mock.calls.at(-1)?.args).toMatchObject({
          projectId: "p-beansie",
          title: "Fix the flaky test",
        });
        const binding = yield* getBinding(general);
        const session = yield* PiDurableService.use((pi) =>
          pi.getSession(binding?.sessionId ?? ""),
        );
        expect(Option.getOrThrow(session).messages.at(-1)?.message).toMatchObject({
          role: "user",
          content: `[/t3 start]: I started the T3 Code thread "Fix the flaky test" (threadId: thread-2, link: ${URL_PREFIX}/thread-2) with this task:\nFix the   flaky test\nIt fails on CI.`,
        });

        const deepLink = yield* runVisibleCommand(general, "t3 start", {
          title: DEEP_LINK_TITLE,
          message: "explore",
          scratch: "true",
        });
        expect(deepLink.reply).toBe(
          [
            `🚀 Started T3 thread **${DEEP_LINK_TITLE}**`,
            "`t3-thread://v2/env-1/thread-3`",
            "**Thread:** `thread-3`",
          ].join("\n"),
        );

        const callCount = mock.calls.length;
        const conflict = yield* runVisibleCommand(general, "t3 start", {
          title: "x",
          message: "y",
          scratch: "true",
          worktree: "origin/main",
        });
        expect(conflict.reply).toBe("scratch cannot be combined with a project or a worktree.");
        expect(mock.calls).toHaveLength(callCount);

        const ambiguous = yield* runVisibleCommand(general, "t3 start", {
          title: "x",
          message: "y",
          project: "dusty",
        });
        expect(ambiguous.reply).toContain("matches more than one T3 Code project");

        const projects = yield* runVisibleCommand(general, "t3 projects");
        expect(projects.ephemeral).toBe(true);
        expect(projects.reply).toBe(
          [
            "**T3 Code projects**",
            "• **beansie-bot** · `/repo/beansie-bot` · `p-beansie`",
            "• **dusty** · `/repo/dusty` · `p-dusty`",
            "• **dusty** · `/forks/dusty` · `p-dusty-2`",
          ].join("\n"),
        );
      }).pipe(Effect.provide(layer));

      const offline = yield* setupDiscord();
      const quiet = offline.discord.addChannel("quiet");
      const disabled = yield* runVisibleCommand(quiet, "t3 start", {
        title: "x",
        message: "y",
      }).pipe(Effect.provide(offline.layer));
      expect(disabled.reply).toBe(T3_NOT_CONFIGURED);
    });

    await runScoped(program);
  }, 20_000);

  it("replays launches from unbound and busy channels in order, even after withdrawing a follow-up", async () => {
    const program = Effect.gen(function* () {
      const mock = yield* startMockT3;
      const { discord, faux, layer } = yield* setupDiscord({
        T3_MCP_URL: mock.url,
        T3_MCP_TOKEN: TOKEN,
      });
      const general = discord.addChannel("general");
      let firstPrompt = "";
      let followupInput: Message | undefined;
      faux.setResponses([
        async (...args) => {
          const answer = await echoPrompts(...args);
          firstPrompt = answer.content
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("");
          return longAnswer(20_000);
        },
        (...args) => {
          followupInput = args[0].messages.at(-1);
          return echoPrompts(...args);
        },
        echoPrompts,
      ]);
      const launch = (title: string) =>
        runVisibleCommand(general, "t3 start", { title, message: title, scratch: "true" });

      yield* Effect.gen(function* () {
        yield* recoverTurns;
        expect((yield* launch("First")).reply).toContain("thread-1");
        expect(yield* getBinding(general)).toBeUndefined();

        const first = yield* Effect.forkChild(handle(discord.post(general, "first turn")));
        yield* waitUntil(() => firstPrompt !== "");
        expect(mentionedThreadIds(firstPrompt)).toEqual(["threadId: thread-1"]);

        expect((yield* launch("Second")).reply).toContain("thread-2");
        expect((yield* launch("Third")).reply).toContain("thread-3");
        const withdrawn = discord.post(general, "withdraw this follow-up");
        const queued = yield* Effect.forkChild(handle(withdrawn));
        yield* waitUntil(() => withdrawn.reactionLog.includes("👀"));
        expect((yield* runVisibleCommand(general, "stop")).reply).toBe("Stopped.");

        const followup = discord.post(general, "what threads have I started?");
        yield* handle(followup);
        yield* Fiber.join(first);
        yield* Fiber.join(queued);
        expect(discord.replyTo(withdrawn)?.content).toBe("Stopped.");
        const expected = ["threadId: thread-1", "threadId: thread-2", "threadId: thread-3"];
        const answer = discord.replyTo(followup)?.content ?? "";
        expect(mentionedThreadIds(answer)).toEqual(expected);
        expect(answer).not.toContain(withdrawn.content);
        expect(followupInput).toMatchObject({
          role: "user",
          content: [
            { type: "text", text: expect.stringContaining("threadId: thread-2") },
            { type: "text", text: expect.stringContaining("threadId: thread-3") },
            { type: "text", text: followup.content },
          ],
        });

        const again = discord.post(general, "and again?");
        yield* handle(again);
        expect(mentionedThreadIds(discord.replyTo(again)?.content ?? "")).toEqual(expected);
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);
});
