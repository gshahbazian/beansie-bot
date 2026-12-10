import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Effect, Schema } from "effect";
import type { Context as ChordContext } from "@earendil-works/chord/context";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";

import { truncate } from "../discord/format.ts";
import { getPrompt } from "../prompts.ts";
import { T3CodeService } from "./client.ts";
import type { T3ThreadView } from "./client.ts";

const MAX_SHOW_MESSAGES = 50;
const DEFAULT_SHOW_MESSAGES = 10;
const MAX_PROJECTS = 100;
const MAX_MESSAGE_TEXT_CHARS = 2000;
const MAX_TOOL_OUTPUT_BYTES = 40_000;
const SEND_MODES = ["auto", "queue", "steer", "restart"] as const;

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

const render = (value: unknown) => JSON.stringify(value, null, 2);

const MAX_ID_CHARS = 200;
const MAX_TITLE_CHARS = 300;
const MAX_PATH_CHARS = 500;
const MAX_LINK_CHARS = 2000;

const clip = (value: string | null, maxLength: number) =>
  value === null ? null : truncate(value, maxLength);

const boundThread = (thread: T3ThreadView["thread"]): T3ThreadView["thread"] => ({
  ...thread,
  threadId: truncate(thread.threadId, MAX_ID_CHARS),
  title: truncate(thread.title, MAX_TITLE_CHARS),
  link: truncate(thread.link, MAX_LINK_CHARS),
  status: truncate(thread.status, MAX_ID_CHARS),
  activeRunId: clip(thread.activeRunId, MAX_ID_CHARS),
  branch: clip(thread.branch, MAX_PATH_CHARS),
  worktreePath: clip(thread.worktreePath, MAX_PATH_CHARS),
  updatedAt: clip(thread.updatedAt, MAX_ID_CHARS),
});

const boundThreadView = (view: T3ThreadView): T3ThreadView => {
  const thread = boundThread(view.thread);
  const messages = view.messages.map((message) => {
    const text = truncate(message.text, MAX_MESSAGE_TEXT_CHARS);
    return {
      ...message,
      runId: clip(message.runId, MAX_ID_CHARS),
      text,
      truncated: message.truncated || text.length < message.text.length,
    };
  });
  let start = 0;
  let bounded: T3ThreadView = { thread, messages };
  while (byteLength(render(bounded)) > MAX_TOOL_OUTPUT_BYTES && start < messages.length) {
    start += 1;
    bounded = { thread, messages: messages.slice(start) };
  }
  return bounded;
};

const Text = Schema.String.check(Schema.isPattern(/\S/u, { expected: "non-blank text" }));

const ProjectsArgs = Schema.Struct({});

const StartArgs = Schema.Struct({
  projectId: Schema.optional(Text),
  scratch: Schema.optional(Schema.Boolean),
  title: Text,
  message: Text,
  worktree: Schema.optional(Text),
  branch: Schema.optional(Text),
});

const SendArgs = Schema.Struct({
  threadId: Text,
  message: Text,
  mode: Schema.optional(Schema.Literals(SEND_MODES)),
});

const ShowArgs = Schema.Struct({
  threadId: Text,
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_SHOW_MESSAGES })),
  ),
});

const StopArgs = Schema.Struct({ threadId: Text, reason: Schema.optional(Text) });

const decodeProjectsArgs = Schema.decodeUnknownEffect(ProjectsArgs);
const decodeStartArgs = Schema.decodeUnknownEffect(StartArgs);
const decodeSendArgs = Schema.decodeUnknownEffect(SendArgs);
const decodeShowArgs = Schema.decodeUnknownEffect(ShowArgs);
const decodeStopArgs = Schema.decodeUnknownEffect(StopArgs);

const stringProperty = (description: string) => ({ type: "string", description }) as const;

const threadIdProperty = stringProperty("T3 Code thread ID");

const projectsParameters = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

const startParameters = {
  type: "object",
  properties: {
    projectId: stringProperty("T3 Code project ID from t3_projects"),
    scratch: {
      type: "boolean",
      description: "Start in a new scratch folder with no project (not with projectId or worktree)",
    },
    title: stringProperty("Short thread title"),
    message: stringProperty("The complete task for the T3 Code agent"),
    worktree: stringProperty(
      "Optional branch, tag, or commit to base a new git worktree on, such as origin/main",
    ),
    branch: stringProperty("Optional branch name for the new worktree (needs worktree)"),
  },
  required: ["title", "message"],
  additionalProperties: false,
} as const;

const sendParameters = {
  type: "object",
  properties: {
    threadId: threadIdProperty,
    message: stringProperty("Message to send to the thread"),
    mode: {
      type: "string",
      enum: SEND_MODES,
      description: 'How to deliver the message (default "auto")',
    },
  },
  required: ["threadId", "message"],
  additionalProperties: false,
} as const;

const showParameters = {
  type: "object",
  properties: {
    threadId: threadIdProperty,
    limit: {
      type: "integer",
      minimum: 1,
      maximum: MAX_SHOW_MESSAGES,
      description: `How many of the latest messages to include (default ${DEFAULT_SHOW_MESSAGES})`,
    },
  },
  required: ["threadId"],
  additionalProperties: false,
} as const;

const stopParameters = {
  type: "object",
  properties: {
    threadId: threadIdProperty,
    reason: stringProperty("Optional reason shown in the thread"),
  },
  required: ["threadId"],
  additionalProperties: false,
} as const;

const textResult = (text: string, isError = false): ToolExecutionResult => ({
  output: [{ type: "text", text }],
  isError,
});

const invalidArgs = (expected: string) => Effect.mapError(() => `Expected ${expected}.`);

export const t3Extension = Effect.gen(function* () {
  const t3 = yield* T3CodeService;
  const runPromise = Effect.runPromiseWith(yield* Effect.context());

  const runTool = <A>(effect: Effect.Effect<A, string>, context: ChordContext) =>
    runPromise(
      effect.pipe(
        Effect.map((value) => textResult(render(value))),
        Effect.catch((error) => Effect.succeed(textResult(error, true))),
      ),
      { signal: context.abortSignal },
    );

  const fromT3 = Effect.mapError(({ message }: { readonly message: string }) => message);

  const t3Projects = defineTool({
    name: "t3_projects",
    description: getPrompt("tools/t3-projects"),
    parameters: projectsParameters,
    replay: "safe",
    execute: (args, _api, context) =>
      runTool(
        decodeProjectsArgs(args).pipe(
          invalidArgs("{}"),
          Effect.flatMap(() => t3.listProjects({ limit: MAX_PROJECTS }).pipe(fromT3)),
        ),
        context,
      ),
  });

  const t3Start = defineTool({
    name: "t3_start",
    description: getPrompt("tools/t3-start"),
    parameters: startParameters,
    replay: "unsafe",
    execute: (args, _api, context) =>
      runTool(
        decodeStartArgs(args).pipe(
          invalidArgs(
            "{ title: string, message: string, projectId?: string, scratch?: boolean, worktree?: string, branch?: string }",
          ),
          Effect.flatMap((options) => t3.launchThread(options).pipe(fromT3)),
        ),
        context,
      ),
  });

  const t3Send = defineTool({
    name: "t3_send",
    description: getPrompt("tools/t3-send"),
    parameters: sendParameters,
    replay: "unsafe",
    execute: (args, _api, context) =>
      runTool(
        decodeSendArgs(args).pipe(
          invalidArgs(`{ threadId: string, message: string, mode?: ${SEND_MODES.join(" | ")} }`),
          Effect.flatMap((options) => t3.sendThread(options).pipe(fromT3)),
        ),
        context,
      ),
  });

  const t3Show = defineTool({
    name: "t3_show",
    description: getPrompt("tools/t3-show"),
    parameters: showParameters,
    replay: "safe",
    execute: (args, _api, context) =>
      runTool(
        decodeShowArgs(args).pipe(
          invalidArgs(`{ threadId: string, limit?: 1-${MAX_SHOW_MESSAGES} }`),
          Effect.flatMap(({ threadId, limit }) =>
            t3.readThread({ threadId, limit: limit ?? DEFAULT_SHOW_MESSAGES }).pipe(fromT3),
          ),
          Effect.map(boundThreadView),
        ),
        context,
      ),
  });

  const t3Stop = defineTool({
    name: "t3_stop",
    description: getPrompt("tools/t3-stop"),
    parameters: stopParameters,
    replay: "unsafe",
    execute: (args, _api, context) =>
      runTool(
        decodeStopArgs(args).pipe(
          invalidArgs("{ threadId: string, reason?: string }"),
          Effect.flatMap((options) => t3.interruptThread(options).pipe(fromT3)),
        ),
        context,
      ),
  });

  return defineExtension({
    name: "t3",
    tools: [t3Projects, t3Start, t3Send, t3Show, t3Stop],
  });
});
