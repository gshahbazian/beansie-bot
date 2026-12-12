import { Option, Redacted, Schema } from "effect";

import { CliEvent, OptionalCount, OptionalText } from "./shared.ts";
import type { McpTurnHandle } from "../../mcp/service.ts";
import type { CliConversation, CliExchange, CliRequest } from "./shared.ts";

const PROTOCOL_VERSION = 1;
const DEFAULT_MODEL_ID = "default";
const MCP_SERVER_NAME = "beansie";
const METHOD_NOT_FOUND = -32_601;
const RAN_TOOL_STATUSES: ReadonlySet<string> = new Set(["in_progress", "completed"]);

const RequestId = Schema.Union([Schema.String, Schema.Number]);

const Envelope = Schema.Struct({
  id: Schema.optional(RequestId),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Unknown),
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
});

const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope));

const AcpUsage = Schema.Struct({
  inputTokens: OptionalCount,
  outputTokens: OptionalCount,
  cachedReadTokens: OptionalCount,
  cachedWriteTokens: OptionalCount,
  thoughtTokens: OptionalCount,
});

const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });

const ChunkUpdate = Schema.Struct({
  sessionUpdate: Schema.Literals(["agent_message_chunk", "agent_thought_chunk"]),
  content: Schema.Unknown,
  messageId: OptionalText,
});

const ToolUpdate = Schema.Struct({
  sessionUpdate: Schema.Literals(["tool_call", "tool_call_update"]),
  toolCallId: Schema.String,
  name: OptionalText,
  title: OptionalText,
  kind: OptionalText,
  status: OptionalText,
});

const UsageUpdate = Schema.Struct({
  sessionUpdate: Schema.Literal("usage_update"),
  _meta: Schema.optional(
    Schema.Struct({
      antigravity: Schema.optional(Schema.Struct({ turnUsage: Schema.optional(AcpUsage) })),
    }),
  ),
});

const SessionNotification = Schema.Struct({
  sessionId: Schema.String,
  update: Schema.Union([ChunkUpdate, ToolUpdate, UsageUpdate]),
});

const InitializeResult = Schema.Struct({
  agentCapabilities: Schema.optional(
    Schema.Struct({
      mcpCapabilities: Schema.optional(Schema.Struct({ http: Schema.optional(Schema.Boolean) })),
    }),
  ),
});

const NewSessionResult = Schema.Struct({ sessionId: Schema.String });

const PromptResult = Schema.Struct({
  stopReason: Schema.String,
  usage: Schema.optional(Schema.NullOr(AcpUsage)),
});

const PermissionRequest = Schema.Struct({
  options: Schema.Array(Schema.Struct({ optionId: Schema.String, kind: Schema.String })),
});

const decodeNotification = Schema.decodeUnknownOption(SessionNotification);
const decodeText = Schema.decodeUnknownOption(TextBlock);
const decodeInitialize = Schema.decodeUnknownOption(InitializeResult);
const decodeNewSession = Schema.decodeUnknownOption(NewSessionResult);
const decodePrompt = Schema.decodeUnknownOption(PromptResult);
const decodePermission = Schema.decodeUnknownOption(PermissionRequest);

type JsonValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<JsonValue>
  | { readonly [key: string]: JsonValue };

type AcpParams = { readonly [key: string]: JsonValue };

interface JsonRpcMessage {
  readonly id?: typeof RequestId.Type;
  readonly method?: string;
  readonly params?: AcpParams;
  readonly result?: AcpParams;
  readonly error?: { readonly code: number; readonly message: string };
}

type StepOutcome =
  | { readonly kind: "continue"; readonly events: ReadonlyArray<CliEvent> }
  | { readonly kind: "done"; readonly events: ReadonlyArray<CliEvent> };

interface Step {
  readonly method: string;
  readonly params: () => AcpParams;
  readonly isOptional?: true;
  readonly onResult: (result: unknown) => StepOutcome;
}

export interface AcpTurn {
  readonly request: CliRequest;
  readonly mcp: McpTurnHandle | undefined;
  readonly prompt: string;
  readonly cliName: string;
}

const proceed = (events: ReadonlyArray<CliEvent> = []): StepOutcome => ({
  kind: "continue",
  events,
});

const finish = (events: ReadonlyArray<CliEvent>): StepOutcome => ({ kind: "done", events });

const toThoughtLevel = (effort: string) => {
  switch (effort) {
    case "minimal":
      return "low";
    case "max":
      return "xhigh";
    default:
      return effort;
  }
};

const line = (message: JsonRpcMessage) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;

const toUsage = (usage: typeof AcpUsage.Type) =>
  CliEvent.UsageReported({
    usage: {
      input: usage.inputTokens ?? 0,
      output: usage.outputTokens ?? 0,
      cacheRead: usage.cachedReadTokens ?? 0,
      cacheWrite: usage.cachedWriteTokens ?? 0,
      reasoning: usage.thoughtTokens ?? 0,
    },
  });

const toOutcome = (stopReason: string, cliName: string) => {
  switch (stopReason) {
    case "end_turn":
    case "refusal":
      return CliEvent.Finished({ reason: "stop", text: "" });
    case "max_tokens":
    case "max_turn_requests":
      return CliEvent.Finished({ reason: "length", text: "" });
    case "cancelled":
      return CliEvent.Failed({ message: `${cliName} cancelled the turn` });
    default:
      return CliEvent.Failed({ message: `${cliName} stopped with ${stopReason}` });
  }
};

const mcpServers = (mcp: McpTurnHandle | undefined) => {
  if (mcp === undefined) {
    return [];
  }
  const token = Redacted.value(mcp.env.BEANSIE_MCP_TOKEN);
  return [
    {
      type: "http",
      name: MCP_SERVER_NAME,
      url: mcp.url,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    },
  ];
};

export const choosePermission = (
  options: typeof PermissionRequest.Type.options,
  toolsEnabled: boolean,
) => {
  const kind = toolsEnabled ? "allow_once" : "reject_once";
  const option = options.find((candidate) => candidate.kind === kind);
  if (option === undefined) {
    return { outcome: "cancelled" };
  }
  return { outcome: "selected", optionId: option.optionId };
};

class AcpConversation implements CliConversation {
  readonly isInteractive = true;
  readonly opening: string;
  readonly #turn: AcpTurn;
  readonly #steps: Array<Step>;
  #sessionId = "";
  #nextId = 1;
  #pending: { readonly id: number; readonly step: Step } | undefined;
  #textMessageId: string | undefined;

  constructor(turn: AcpTurn) {
    this.#turn = turn;
    this.#steps = this.#plan();
    this.opening = this.#sendNext();
  }

  receive(text: string): CliExchange {
    return Option.match(decodeEnvelope(text), {
      onNone: () => this.#exchange([]),
      onSome: (envelope) => {
        if (envelope.method !== undefined && envelope.id !== undefined) {
          return this.#answer(envelope.id, envelope.method, envelope.params);
        }
        if (envelope.method === "session/update") {
          return this.#exchange(this.#onUpdate(envelope.params));
        }
        if (envelope.method === undefined && envelope.id === this.#pending?.id) {
          return this.#onResponse(envelope.result, envelope.error?.message);
        }
        return this.#exchange([]);
      },
    });
  }

  #plan(): Array<Step> {
    const { request, mcp, prompt, cliName } = this.#turn;
    const steps: Array<Step> = [
      {
        method: "initialize",
        params: () => ({
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: "beansie", version: "1.0.0" },
        }),
        onResult: (result) => {
          const supportsHttp = Option.exists(
            decodeInitialize(result),
            (value) => value.agentCapabilities?.mcpCapabilities?.http === true,
          );
          if (mcp !== undefined && !supportsHttp) {
            return finish([
              CliEvent.Failed({ message: `${cliName} does not accept HTTP MCP servers` }),
            ]);
          }
          return proceed();
        },
      },
      {
        method: "session/new",
        params: () => ({ cwd: request.cwd, mcpServers: mcpServers(mcp) }),
        onResult: (result) =>
          Option.match(decodeNewSession(result), {
            onNone: () =>
              finish([CliEvent.Failed({ message: `${cliName} did not return a session ID` })]),
            onSome: ({ sessionId }) => {
              this.#sessionId = sessionId;
              return proceed([CliEvent.SessionStarted({ sessionId })]);
            },
          }),
      },
    ];
    if (request.toolsEnabled) {
      steps.push(this.#sessionStep("session/set_mode", { modeId: "auto" }));
    }
    if (request.model !== DEFAULT_MODEL_ID) {
      steps.push(
        this.#sessionStep("session/set_config_option", { configId: "model", value: request.model }),
      );
    }
    if (request.effort !== undefined) {
      const value = toThoughtLevel(request.effort);
      steps.push({
        ...this.#sessionStep("session/set_config_option", { configId: "thought_level", value }),
        isOptional: true,
      });
    }
    steps.push({
      method: "session/prompt",
      params: () => ({ sessionId: this.#sessionId, prompt: [{ type: "text", text: prompt }] }),
      onResult: (result) =>
        Option.match(decodePrompt(result), {
          onNone: () =>
            finish([CliEvent.Failed({ message: `${cliName} returned an unreadable result` })]),
          onSome: ({ stopReason, usage }) => {
            const outcome = toOutcome(stopReason, cliName);
            return finish(usage ? [toUsage(usage), outcome] : [outcome]);
          },
        }),
    });
    return steps;
  }

  #sessionStep(method: string, params: AcpParams): Step {
    return {
      method,
      params: () => ({ sessionId: this.#sessionId, ...params }),
      onResult: () => proceed(),
    };
  }

  #sendNext() {
    const step = this.#steps.shift();
    if (step === undefined) {
      this.#pending = undefined;
      return "";
    }
    const id = this.#nextId;
    this.#nextId += 1;
    this.#pending = { id, step };
    return line({ id, method: step.method, params: step.params() });
  }

  #onResponse(result: unknown, error: string | undefined): CliExchange {
    const step = this.#pending?.step;
    if (step === undefined) {
      return this.#exchange([]);
    }
    if (error !== undefined && step.isOptional !== true) {
      const message = `${this.#turn.cliName} rejected ${step.method}: ${error}`;
      return this.#exchange([CliEvent.Failed({ message })], [], true);
    }
    const outcome = error === undefined ? step.onResult(result) : proceed();
    if (outcome.kind === "done") {
      this.#pending = undefined;
      return this.#exchange(outcome.events, [], true);
    }
    return this.#exchange(outcome.events, [this.#sendNext()]);
  }

  #answer(id: typeof RequestId.Type, method: string, params: unknown): CliExchange {
    if (method !== "session/request_permission") {
      const error = { code: METHOD_NOT_FOUND, message: `Method not found: ${method}` };
      return this.#exchange([], [line({ id, error })]);
    }
    const options = Option.match(decodePermission(params), {
      onNone: () => [],
      onSome: (request) => request.options,
    });
    const outcome = choosePermission(options, this.#turn.request.toolsEnabled);
    return this.#exchange([], [line({ id, result: { outcome } })]);
  }

  #onUpdate(params: unknown): ReadonlyArray<CliEvent> {
    const notification = decodeNotification(params);
    if (Option.isNone(notification) || notification.value.sessionId !== this.#sessionId) {
      return [];
    }
    const { update } = notification.value;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        return this.#onText(update.content, update.messageId ?? undefined);
      case "agent_thought_chunk":
        return Option.match(decodeText(update.content), {
          onNone: () => [],
          onSome: ({ text }) => [CliEvent.ThinkingDelta({ text })],
        });
      case "tool_call":
      case "tool_call_update":
        if (!RAN_TOOL_STATUSES.has(update.status ?? "")) {
          return [];
        }
        return [
          CliEvent.ToolUse({
            callId: update.toolCallId,
            name: update.name ?? update.kind ?? "tool",
            detail: update.title ?? "",
          }),
        ];
      case "usage_update": {
        const usage = update._meta?.antigravity?.turnUsage;
        return usage === undefined ? [] : [toUsage(usage)];
      }
    }
  }

  #onText(content: unknown, messageId: string | undefined): ReadonlyArray<CliEvent> {
    return Option.match(decodeText(content), {
      onNone: () => [],
      onSome: ({ text }) => {
        const previous = this.#textMessageId;
        this.#textMessageId = messageId;
        const delta = CliEvent.TextDelta({ text });
        const isNewMessage = previous !== undefined && messageId !== previous;
        return isNewMessage ? [CliEvent.BlockEnd(), delta] : [delta];
      },
    });
  }

  #exchange(
    events: ReadonlyArray<CliEvent>,
    replies: ReadonlyArray<string> = [],
    isComplete = false,
  ): CliExchange {
    return { events, replies: replies.filter((reply) => reply !== ""), isComplete };
  }
}

export const acpConversation = (turn: AcpTurn): CliConversation => new AcpConversation(turn);
