import { randomUUID } from "node:crypto";
import {
  clampThinkingLevel,
  createAssistantMessageEventStream,
  createProvider,
  getCurrentSystemPrompt,
  getCurrentTools,
  lazyStream,
} from "@earendil-works/pi-ai";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { Cause, Data, Effect, Exit, Fiber, Match, Option, Queue, Schema, Stream } from "effect";
import { ChildProcess } from "effect/process";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  ImageContent,
  Message,
  Model,
  Provider,
  SimpleStreamOptions,
  TextContent,
  ThinkingContent,
  ToolCall,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type { Scope, Redacted } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import { outcomeOf, traced } from "../../telemetry.ts";
import type { BeansieMcpError, McpTurnHandle } from "../../mcp/service.ts";
import type { CliToolStatus } from "./status.ts";

const CLI_API = "cli";
const DEFAULT_MODEL_ID = "default";
const MAX_DETAIL_CHARS = 200;
const KILL_GRACE = "3 seconds";
const OUTPUT_DRAIN_GRACE = "1 second";
const EXIT_GRACE = "5 seconds";
const TOOL_CONTEXT_TIMEOUT = "3 seconds";
const MAX_STDERR_CHARS = 2000;
const PROMPT_TAG =
  /<(?=\/?(?:conversation_history|latest_user_message|user|assistant|tool_result|system_instructions)\b)/giu;

export const CliRequest = Schema.Struct({
  model: Schema.String,
  effort: Schema.UndefinedOr(Schema.String),
  systemPrompt: Schema.String,
  prompt: Schema.String,
  cwd: Schema.String,
  toolsEnabled: Schema.Boolean,
});

export type CliRequest = typeof CliRequest.Type;

export interface CliTurnGrant {
  readonly cwd: string;
  readonly turn: Pick<CliToolStatus, "conversationId" | "submissionIds">;
  readonly registerMcpTurn?: Effect.Effect<McpTurnHandle | undefined, BeansieMcpError, Scope.Scope>;
  readonly preserveToolContext?: (text: string) => Effect.Effect<void>;
}

export type AuthorizedCliRequest = CliRequest & CliTurnGrant;

const authorizedRequests = new WeakMap<object, AuthorizedCliRequest>();

export const authorizeCliRequest = (request: CliRequest, grant: CliTurnGrant) => {
  const authorized = { ...request, ...grant };
  authorizedRequests.set(authorized, authorized);
  return authorized;
};

const MODEL_ONLY_TURN = { conversationId: "", submissionIds: [] };

export const authorizeModelOnlyRequest = (payload: unknown) => {
  if (!Schema.is(CliRequest)(payload) || payload.toolsEnabled) {
    return undefined;
  }
  return authorizeCliRequest(payload, { cwd: payload.cwd, turn: MODEL_ONLY_TURN });
};

const consumeAuthorization = (payload: unknown) => {
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }
  const authorized = authorizedRequests.get(payload);
  authorizedRequests.delete(payload);
  return authorized;
};

export const OptionalText = Schema.optional(Schema.NullOr(Schema.String));
export const OptionalCount = Schema.optional(Schema.NullOr(Schema.Number));

export interface CliExchange {
  readonly events: ReadonlyArray<CliEvent>;
  readonly replies: ReadonlyArray<string>;
  readonly isComplete: boolean;
}

export interface CliConversation {
  readonly opening: string;
  readonly isInteractive: boolean;
  readonly receive: (line: string) => CliExchange;
}

export interface CliInvocation {
  readonly args: ReadonlyArray<string>;
  readonly conversation: CliConversation;
  readonly env?: Readonly<Record<string, string | Redacted.Redacted<string>>>;
}

export const oneShotConversation = (
  stdin: string,
  parseLine: (line: string) => ReadonlyArray<CliEvent>,
): CliConversation => ({
  opening: stdin,
  isInteractive: false,
  receive: (line) => ({ events: parseLine(line), replies: [], isComplete: false }),
});

export interface CliUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly reasoning: number;
}

export type CliEvent = Data.TaggedEnum<{
  readonly TextDelta: { readonly text: string };
  readonly ThinkingDelta: { readonly text: string };
  readonly BlockEnd: Record<never, never>;
  readonly ToolUse: {
    readonly callId: string | undefined;
    readonly name: string;
    readonly detail: string;
  };
  readonly UsageReported: { readonly usage: CliUsage };
  readonly SessionStarted: { readonly sessionId: string };
  readonly Finished: { readonly reason: "stop" | "length"; readonly text: string };
  readonly Failed: { readonly message: string };
}>;

export const CliEvent = Data.taggedEnum<CliEvent>();

export interface CliAdapter {
  readonly id: string;
  readonly name: string;
  readonly models: ReadonlyArray<Model<Api>>;
  readonly supportsMcp?: true;
  readonly invocation: (
    request: AuthorizedCliRequest,
    mcp: McpTurnHandle | undefined,
  ) => CliInvocation;
}

type CliRunFork = (
  effect: Effect.Effect<void, CliProcessError, ChildProcessSpawner.ChildProcessSpawner>,
  options?: Effect.RunOptions,
) => Fiber.Fiber<void, CliProcessError>;

export interface CliProviderOptions {
  readonly binary: string;
  readonly defaultCwd: string;
  readonly runFork: CliRunFork;
  readonly onToolUse: (status: CliToolStatus) => void;
  readonly recordSession?: (sessionId: string) => Effect.Effect<void>;
}

class CliProcessError extends Data.TaggedError("CliProcessError")<{
  readonly message: string;
  readonly stderr: string;
}> {}

export const toCliModel = (provider: string, model: Model<Api>, id = model.id): Model<Api> => ({
  id,
  name: model.name,
  api: CLI_API,
  provider,
  baseUrl: "",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: model.reasoning,
  thinkingLevelMap: { ...model.thinkingLevelMap, minimal: "low" },
  contextWindow: model.contextWindow,
  maxTokens: model.maxTokens,
});

export const toDefaultCliModel = (provider: string, reference: Model<Api>): Model<Api> => ({
  ...toCliModel(provider, reference, DEFAULT_MODEL_ID),
  name: "CLI default",
  reasoning: true,
  thinkingLevelMap: {
    minimal: "low",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  },
});

export const isCliModel = (model: { readonly api: Api }) => model.api === CLI_API;

export const hasCliToolContext = (
  message: Message,
): message is AssistantMessage & { readonly beansieToolContext: string } =>
  message.role === "assistant" &&
  "beansieToolContext" in message &&
  typeof message.beansieToolContext === "string" &&
  message.beansieToolContext !== "";

export const formatCliToolContext = (text: string) =>
  `<beansie_tool_log>
${text.replaceAll(/<(?=\/?beansie_tool_log\b)/giu, "&lt;")}
</beansie_tool_log>`;

export const includeCliToolContext = (message: Message): Message => {
  if (!hasCliToolContext(message)) {
    return message;
  }
  return {
    ...message,
    content: [
      { type: "text", text: formatCliToolContext(message.beansieToolContext) },
      ...message.content,
    ],
  };
};

export const modelArgs = (request: CliRequest) =>
  request.model === DEFAULT_MODEL_ID ? [] : ["--model", request.model];

const escapePromptTags = (text: string) => text.replaceAll(PROMPT_TAG, "&lt;");

const renderBlock = (block: TextContent | ThinkingContent | ImageContent | ToolCall) => {
  switch (block.type) {
    case "text":
      return block.text;
    case "image":
      return `[image omitted: ${block.mimeType}]`;
    case "toolCall":
      return `[called tool ${block.name} with ${JSON.stringify(block.arguments)}]`;
    case "thinking":
      return "";
  }
};

const renderContent = (content: Exclude<Message, { role: "system" }>["content"]) => {
  if (typeof content === "string") {
    return escapePromptTags(content);
  }
  const blocks = content.map(renderBlock).filter((text) => text !== "");
  return escapePromptTags(blocks.join("\n"));
};

const truncate = (text: string, maxChars: number) => {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n[${text.length - maxChars} more characters truncated]`;
};

const renderTurn = (message: Message, maxToolResultChars: number) => {
  switch (message.role) {
    case "system":
      return [];
    case "toolResult": {
      const text = truncate(renderContent(message.content), maxToolResultChars);
      return [`<tool_result>\n${text}\n</tool_result>`];
    }
    case "user":
    case "assistant": {
      const text = renderContent(message.content);
      if (text === "") {
        return [];
      }
      return [`<${message.role}>\n${text}\n</${message.role}>`];
    }
  }
};

export const renderHistory = (
  messages: ReadonlyArray<Message>,
  maxToolResultChars = Number.POSITIVE_INFINITY,
) => {
  const turns = messages.flatMap((message) => renderTurn(message, maxToolResultChars));
  if (turns.length === 0) {
    return "";
  }
  return `<conversation_history>\n${turns.join("\n")}\n</conversation_history>`;
};

const renderRequest = (latest: Message | undefined) => {
  if (latest?.role !== "user") {
    return "Continue the conversation from where the history ends.";
  }
  return `<latest_user_message>\n${renderContent(latest.content)}\n</latest_user_message>\n\nReply to the latest user message.`;
};

export const renderPrompt = (context: TranscriptContext) => {
  const turns = context.messages.filter((message) => message.role !== "system");
  const latest = turns.at(-1);
  const history = renderHistory(latest?.role === "user" ? turns.slice(0, -1) : turns);
  return [history, renderRequest(latest)].filter((section) => section !== "").join("\n\n");
};

export const withSystemBlock = (request: CliRequest) => {
  if (request.systemPrompt === "") {
    return request.prompt;
  }
  return `<system_instructions>\n${request.systemPrompt}\n</system_instructions>\n\n${request.prompt}`;
};

const resolveEffort = (model: Model<Api>, options: SimpleStreamOptions | undefined) => {
  if (options?.reasoning === undefined || !model.reasoning) {
    return undefined;
  }
  const level = clampThinkingLevel(model, options.reasoning);
  if (level === "off") {
    return undefined;
  }
  return model.thinkingLevelMap?.[level] ?? level;
};

const buildRequest = async (
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
  defaultCwd: string,
) => {
  const request: CliRequest = {
    model: model.id,
    effort: resolveEffort(model, options),
    systemPrompt: getCurrentSystemPrompt(context.messages),
    prompt: renderPrompt(context),
    cwd: defaultCwd,
    toolsEnabled: getCurrentTools(context.messages).length > 0,
  };
  const authorized = consumeAuthorization(await options?.onPayload?.(request, model));
  if (authorized === undefined) {
    throw new Error("CLI models only run inside an authorized session turn");
  }
  return authorized;
};

type CliOutcome = Data.TaggedEnum.Value<CliEvent, "Finished" | "Failed">;

interface CliFailure {
  readonly message: string;
  readonly stderr: string;
}

const withoutWhitespace = (text: string) => text.replaceAll(/\s+/gu, "");

class MessageWriter {
  readonly #stream: AssistantMessageEventStream;
  readonly #message: AssistantMessage;
  readonly #promptTokens: number;
  #open: TextContent | ThinkingContent | undefined;
  readonly #cliName: string;
  #outcome: CliOutcome | undefined;
  #sawToolUse = false;
  #answerStart = 0;
  readonly #toolsEnabled: boolean;
  #mcp: McpTurnHandle | undefined;

  constructor(
    stream: AssistantMessageEventStream,
    model: Model<Api>,
    request: CliRequest,
    cliName: string,
  ) {
    this.#cliName = cliName;
    this.#toolsEnabled = request.toolsEnabled;
    this.#stream = stream;
    this.#promptTokens = estimateTextTokens(request.systemPrompt + request.prompt);
    this.#message = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "pending",
      timestamp: Date.now(),
    };
    if (request.effort !== undefined) {
      this.#message.providerThinkingLevel = request.effort;
    }
    stream.push({ type: "start", partial: this.#message });
  }

  watchMcp(mcp: McpTurnHandle) {
    this.#mcp = mcp;
  }

  #terminalMessage() {
    const beansieToolContext = this.#mcp?.readToolContext();
    if (beansieToolContext === undefined || beansieToolContext === "") {
      return this.#message;
    }
    return { ...this.#message, beansieToolContext };
  }

  write(event: CliEvent) {
    CliEvent.$match(event, {
      TextDelta: ({ text }) => this.#appendText(text),
      ThinkingDelta: ({ text }) => this.#appendThinking(text),
      BlockEnd: () => this.#closeBlock(),
      ToolUse: () => {
        this.#sawToolUse = true;
        this.#closeBlock();
        this.#answerStart = this.#message.content.length;
      },
      UsageReported: ({ usage }) => {
        Object.assign(this.#message.usage, usage);
      },
      SessionStarted: () => undefined,
      Finished: (outcome) => {
        this.#outcome = outcome;
      },
      Failed: (outcome) => {
        this.#outcome = outcome;
      },
    });
  }

  end(
    exit: Exit.Exit<void, CliProcessError>,
    aborted: boolean,
    preserveToolContext: CliTurnGrant["preserveToolContext"],
  ): Effect.Effect<void> {
    if (aborted) {
      return this.#fail("aborted", "The request was aborted", preserveToolContext);
    }

    const finished = CliEvent.$is("Finished")(this.#outcome) ? this.#outcome : undefined;
    const failure = this.#findFailure(exit);
    const ranTools =
      this.#toolsEnabled && (this.#sawToolUse || this.#mcp?.sawUnsafeToolCall() === true);
    if (failure !== undefined && !ranTools) {
      return this.#fail(
        "error",
        [failure.message, failure.stderr].filter(Boolean).join(": "),
        preserveToolContext,
      );
    }

    let streamedFrom = 0;
    if (failure === undefined) {
      streamedFrom = this.#answerStart;
    }
    this.#reconcileFinalText(finished?.text ?? "", streamedFrom);
    if (failure === undefined) {
      this.#keepAnswerAfterTools();
      this.#finish(finished?.reason ?? "stop");
      return Effect.void;
    }
    this.#closeBlock();
    this.#appendText(
      `[This turn failed after tools had already run, so it was not retried: ${failure.message}]`,
    );
    this.#finish("stop");
    return Effect.void;
  }

  #keepAnswerAfterTools() {
    if (this.#answerStart === 0) {
      return;
    }
    const answer = this.#message.content.slice(this.#answerStart);
    if (!answer.some((block) => block.type === "text" && block.text.trim() !== "")) {
      return;
    }
    this.#closeBlock();
    const priorThinking = this.#message.content
      .slice(0, this.#answerStart)
      .filter((block) => block.type === "thinking");
    this.#message.content = [...priorThinking, ...answer];
  }

  #findFailure(exit: Exit.Exit<void, CliProcessError>): CliFailure | undefined {
    if (CliEvent.$is("Failed")(this.#outcome)) {
      return { message: this.#outcome.message, stderr: "" };
    }
    if (Exit.isFailure(exit)) {
      return Option.getOrElse(Cause.findErrorOption(exit.cause), () => ({
        message: `${this.#cliName} was interrupted`,
        stderr: "",
      }));
    }
    if (this.#outcome === undefined) {
      return { message: `${this.#cliName} ended without reporting a result`, stderr: "" };
    }
    return undefined;
  }

  #reconcileFinalText(finalText: string, streamedFrom: number) {
    const open = this.#open;
    if (open?.type === "text" && finalText.startsWith(open.text)) {
      this.#appendText(finalText.slice(open.text.length));
      return;
    }
    if (!this.#alreadyStreamed(finalText, streamedFrom)) {
      this.#closeBlock();
      this.#appendText(finalText);
    }
  }

  #alreadyStreamed(finalText: string, fromIndex: number) {
    const expected = withoutWhitespace(finalText);
    let streamed = "";
    for (const block of this.#message.content.slice(fromIndex).toReversed()) {
      if (streamed === expected) {
        return true;
      }
      if (block.type === "text") {
        streamed = withoutWhitespace(block.text) + streamed;
      }
    }
    return streamed === expected;
  }

  #appendText(delta: string) {
    if (delta === "") {
      return;
    }
    if (this.#open?.type !== "text") {
      this.#closeBlock();
      this.#open = { type: "text", text: "" };
      this.#message.content.push(this.#open);
      this.#stream.push({ type: "text_start", ...this.#position() });
    }
    this.#open.text += delta;
    this.#stream.push({ type: "text_delta", delta, ...this.#position() });
  }

  #appendThinking(delta: string) {
    if (delta === "") {
      return;
    }
    if (this.#open?.type !== "thinking") {
      this.#closeBlock();
      this.#open = { type: "thinking", thinking: "" };
      this.#message.content.push(this.#open);
      this.#stream.push({ type: "thinking_start", ...this.#position() });
    }
    this.#open.thinking += delta;
    this.#stream.push({ type: "thinking_delta", delta, ...this.#position() });
  }

  #closeBlock() {
    const block = this.#open;
    this.#open = undefined;
    if (block?.type === "text") {
      this.#stream.push({ type: "text_end", content: block.text, ...this.#position() });
    }
    if (block?.type === "thinking") {
      this.#stream.push({ type: "thinking_end", content: block.thinking, ...this.#position() });
    }
  }

  #position() {
    return { contentIndex: this.#message.content.length - 1, partial: this.#message };
  }

  #finish(reason: "stop" | "length") {
    this.#closeBlock();
    this.#message.stopReason = reason;
    this.#recordContextSize();
    this.#stream.push({ type: "done", reason, message: this.#terminalMessage() });
  }

  #fail(
    reason: "aborted" | "error",
    errorMessage: string,
    preserveToolContext: CliTurnGrant["preserveToolContext"],
  ) {
    this.#closeBlock();
    this.#message.stopReason = reason;
    this.#message.errorMessage = errorMessage;
    this.#recordContextSize();
    const error = this.#terminalMessage();
    const preserved =
      hasCliToolContext(error) && preserveToolContext !== undefined
        ? preserveToolContext(error.beansieToolContext).pipe(
            Effect.interruptible,
            Effect.timeout(TOOL_CONTEXT_TIMEOUT),
            Effect.catchTag("TimeoutError", () =>
              Effect.logWarning("Timed out saving tool results from the failed CLI turn"),
            ),
          )
        : Effect.void;
    return preserved.pipe(
      Effect.andThen(Effect.sync(() => this.#stream.push({ type: "error", reason, error }))),
    );
  }

  #recordContextSize() {
    const text = this.#message.content.map(renderBlock).join("");
    this.#message.usage.totalTokens = this.#promptTokens + estimateTextTokens(text);
  }
}

const acquireMcp = (adapter: CliAdapter, request: AuthorizedCliRequest) => {
  const canUseMcp = adapter.supportsMcp === true && request.toolsEnabled;
  if (!canUseMcp || request.registerMcpTurn === undefined) {
    return Effect.succeed(undefined);
  }
  return request.registerMcpTurn.pipe(
    Effect.mapError(
      ({ message }) =>
        new CliProcessError({
          message: `${adapter.name} could not reach beansie tools`,
          stderr: message,
        }),
    ),
  );
};

const runCli = Effect.fnUntraced(function* (
  adapter: CliAdapter,
  binary: string,
  request: AuthorizedCliRequest,
  onMcp: (mcp: McpTurnHandle) => void,
  onEvent: (event: CliEvent) => void,
) {
  const mcp = yield* acquireMcp(adapter, request);
  if (mcp !== undefined) {
    onMcp(mcp);
  }
  const { args, conversation, env = {} } = adapter.invocation(request, mcp);
  const input = yield* Queue.unbounded<string, Cause.Done>();
  Queue.offerUnsafe(input, conversation.opening);
  if (!conversation.isInteractive) {
    Queue.endUnsafe(input);
  }
  const child = yield* ChildProcess.make(binary, args, {
    cwd: request.cwd,
    stdin: Stream.fromQueue(input).pipe(Stream.encodeText),
    env,
    extendEnv: true,
    forceKillAfter: KILL_GRACE,
  });
  if (mcp !== undefined) {
    yield* Effect.addFinalizer(() => mcp.revoke);
  }

  let stderr = "";
  const stderrFiber = yield* child.stderr.pipe(
    Stream.decodeText,
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS);
      }),
    ),
    Effect.forkScoped,
  );

  let sawFinished = false;
  yield* child.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.interruptWhen(child.exitStatus.pipe(Effect.andThen(Effect.sleep(OUTPUT_DRAIN_GRACE)))),
    Stream.runForEach((line) =>
      Effect.sync(() => {
        const { events, replies, isComplete } = conversation.receive(line);
        for (const reply of replies) {
          Queue.offerUnsafe(input, reply);
        }
        if (isComplete) {
          Queue.endUnsafe(input);
        }
        for (const event of events) {
          if (CliEvent.$is("Finished")(event)) {
            sawFinished = true;
          }
          onEvent(event);
        }
      }),
    ),
  );

  const status = yield* Effect.timeoutOption(child.exitStatus, EXIT_GRACE);
  if (Option.isNone(status)) {
    if (sawFinished) {
      return;
    }
    yield* Effect.timeoutOption(Fiber.await(stderrFiber), OUTPUT_DRAIN_GRACE);
    return yield* new CliProcessError({
      message: `${adapter.name} did not exit after closing stdout`,
      stderr: stderr.trim(),
    });
  }
  const failure = Match.valueTags(status.value, {
    Exited: ({ code }) => (code === 0 ? undefined : `exited with code ${code}`),
    Signaled: ({ signal }) => `was killed by ${signal}`,
  });
  if (failure !== undefined) {
    yield* Effect.timeoutOption(Fiber.await(stderrFiber), OUTPUT_DRAIN_GRACE);
    return yield* new CliProcessError({
      message: `${adapter.name} ${failure}`,
      stderr: stderr.trim(),
    });
  }
}, Effect.scoped);

export const createCliProvider = (adapter: CliAdapter, options: CliProviderOptions): Provider => {
  const { binary, defaultCwd, runFork, onToolUse, recordSession } = options;

  const createToolReporter = (request: AuthorizedCliRequest) => {
    const invocationId = randomUUID();
    const reported = new Set<string>();
    return ({ callId, name, detail }: Data.TaggedEnum.Value<CliEvent, "ToolUse">) => {
      if (callId !== undefined && reported.has(callId)) {
        return;
      }
      if (callId !== undefined) {
        reported.add(callId);
      }
      onToolUse({
        ...request.turn,
        invocationId,
        name,
        detail: detail.slice(0, MAX_DETAIL_CHARS),
      });
    };
  };

  const stream = (
    model: Model<Api>,
    context: TranscriptContext,
    streamOptions?: SimpleStreamOptions,
  ) => {
    const signal = streamOptions?.signal;
    const start = async () => {
      const request = await buildRequest(model, context, streamOptions, defaultCwd);
      signal?.throwIfAborted();

      const events = createAssistantMessageEventStream();
      const writer = new MessageWriter(events, model, request, adapter.name);
      const reportToolUse = createToolReporter(request);
      const toolNames = new Set<string>();
      let usage: CliUsage | undefined;
      let protocolOutcome: "pending" | "finished" | "failed" = "pending";
      const runOutcome = (exit: Exit.Exit<unknown, unknown>) => {
        if (Exit.isSuccess(exit) && protocolOutcome !== "finished") {
          return "error";
        }
        return outcomeOf(exit);
      };
      const recordUsage = Effect.suspend(() =>
        Effect.annotateCurrentSpan({
          "beansie.tool_names": [...toolNames].join(","),
          ...(usage !== undefined && {
            "gen_ai.usage.input_tokens": usage.input,
            "gen_ai.usage.output_tokens": usage.output,
          }),
        }),
      );
      const watchMcp = (mcp: McpTurnHandle) => writer.watchMcp(mcp);
      const run = runCli(adapter, binary, request, watchMcp, (event) => {
        writer.write(event);
        if (CliEvent.$is("UsageReported")(event)) {
          usage = event.usage;
        }
        if (CliEvent.$is("Finished")(event)) {
          protocolOutcome = "finished";
        }
        if (CliEvent.$is("Failed")(event)) {
          protocolOutcome = "failed";
        }
        if (CliEvent.$is("ToolUse")(event)) {
          toolNames.add(event.name);
          reportToolUse(event);
        }
        if (CliEvent.$is("SessionStarted")(event) && recordSession !== undefined) {
          runFork(recordSession(event.sessionId));
        }
      }).pipe(
        Effect.catchTag("PlatformError", () =>
          Effect.fail(
            new CliProcessError({
              message: `Could not run ${binary} in ${request.cwd}`,
              stderr: "",
            }),
          ),
        ),
        Effect.ensuring(recordUsage),
        traced(
          "CliProvider.run",
          { "beansie.model": `${model.provider}/${model.id}`, "beansie.cli": adapter.id },
          runOutcome,
        ),
        Effect.onExit((exit) =>
          writer.end(exit, signal?.aborted === true, request.preserveToolContext),
        ),
      );
      runFork(run, signal === undefined ? {} : { signal });
      return events;
    };
    return lazyStream(model, start, undefined, signal);
  };

  return createProvider({
    id: adapter.id,
    name: adapter.name,
    models: adapter.models,
    auth: {
      apiKey: {
        name: `${adapter.name} login`,
        resolve: async ({ ctx }) => {
          if (!(await ctx.fileExists(binary))) {
            return undefined;
          }
          return { auth: {}, source: binary };
        },
      },
    },
    api: { stream, streamSimple: stream },
  });
};
