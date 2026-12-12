import { getBuiltinModel, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { Option, Schema } from "effect";

import {
  CliEvent,
  createCliProvider,
  oneShotConversation,
  modelArgs,
  OptionalCount,
  OptionalText,
  toCliModel,
  toDefaultCliModel,
} from "./shared.ts";
import type { McpTurnHandle } from "../../mcp/service.ts";
import type { AuthorizedCliRequest, CliAdapter, CliProviderOptions } from "./shared.ts";

const PROVIDER_ID = "cli-claude";
const MCP_TOOL_TIMEOUT_MS = "310000";

const mcpConfig = (url: string) =>
  JSON.stringify({
    mcpServers: {
      beansie: {
        type: "http",
        url,
        headers: { Authorization: "Bearer ${BEANSIE_MCP_TOKEN}" },
      },
    },
  });

const ClaudeUsage = Schema.Struct({
  input_tokens: OptionalCount,
  output_tokens: OptionalCount,
  cache_read_input_tokens: OptionalCount,
  cache_creation_input_tokens: OptionalCount,
  output_tokens_details: Schema.optional(
    Schema.NullOr(Schema.Struct({ thinking_tokens: OptionalCount })),
  ),
});

const ClaudeLine = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("stream_event"),
    parent_tool_use_id: Schema.optional(Schema.Null),
    event: Schema.Union([
      Schema.Struct({
        type: Schema.Literal("content_block_delta"),
        delta: Schema.Union([
          Schema.Struct({ type: Schema.Literal("text_delta"), text: Schema.String }),
          Schema.Struct({ type: Schema.Literal("thinking_delta"), thinking: Schema.String }),
        ]),
      }),
      Schema.Struct({ type: Schema.Literal("content_block_stop") }),
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("assistant"),
    parent_tool_use_id: Schema.optional(Schema.Null),
    message: Schema.Struct({
      content: Schema.Array(
        Schema.Struct({
          type: Schema.String,
          id: OptionalText,
          name: OptionalText,
          input: Schema.optional(Schema.Unknown),
        }),
      ),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("result"),
    subtype: OptionalText,
    is_error: Schema.optional(Schema.NullOr(Schema.Boolean)),
    result: OptionalText,
    errors: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    stop_reason: OptionalText,
    usage: Schema.optional(Schema.NullOr(ClaudeUsage)),
  }),
]);

type ClaudeLine = typeof ClaudeLine.Type;
type ClaudeStreamEvent = Extract<ClaudeLine, { type: "stream_event" }>["event"];
type ClaudeAssistant = Extract<ClaudeLine, { type: "assistant" }>;
type ClaudeResult = Extract<ClaudeLine, { type: "result" }>;

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(ClaudeLine));

const toStreamEvent = (event: ClaudeStreamEvent) => {
  if (event.type === "content_block_stop") {
    return CliEvent.BlockEnd();
  }
  if (event.delta.type === "text_delta") {
    return CliEvent.TextDelta({ text: event.delta.text });
  }
  return CliEvent.ThinkingDelta({ text: event.delta.thinking });
};

const firstText = (input: unknown) => {
  if (typeof input !== "object" || input === null) {
    return "";
  }
  return Object.values(input).find((value) => typeof value === "string") ?? "";
};

const toToolUses = (line: ClaudeAssistant) =>
  line.message.content
    .filter((block) => block.type === "tool_use")
    .map(({ id, name, input }) =>
      CliEvent.ToolUse({
        callId: id ?? undefined,
        name: name ?? "tool",
        detail: firstText(input),
      }),
    );

const toOutcome = (line: ClaudeResult) => {
  const subtype = line.subtype ?? "success";
  if (line.is_error === true || subtype !== "success") {
    const message = line.errors?.join("\n") || line.result || subtype;
    return CliEvent.Failed({ message });
  }
  const reason = line.stop_reason === "max_tokens" ? "length" : "stop";
  return CliEvent.Finished({ reason, text: line.result ?? "" });
};

const toResultEvents = (line: ClaudeResult): ReadonlyArray<CliEvent> => {
  const { usage } = line;
  if (!usage) {
    return [toOutcome(line)];
  }
  const reported = CliEvent.UsageReported({
    usage: {
      input: usage.input_tokens ?? 0,
      output: usage.output_tokens ?? 0,
      cacheRead: usage.cache_read_input_tokens ?? 0,
      cacheWrite: usage.cache_creation_input_tokens ?? 0,
      reasoning: usage.output_tokens_details?.thinking_tokens ?? 0,
    },
  });
  return [reported, toOutcome(line)];
};

const parseLine = (text: string): ReadonlyArray<CliEvent> =>
  Option.match(decodeLine(text), {
    onNone: () => [],
    onSome: (line) => {
      if (line.type === "result") {
        return toResultEvents(line);
      }
      if (line.type === "assistant") {
        return toToolUses(line);
      }
      return [toStreamEvent(line.event)];
    },
  });

const invocation = (request: AuthorizedCliRequest, mcp: McpTurnHandle | undefined) => {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--no-session-persistence",
    ...modelArgs(request),
  ];
  if (request.effort !== undefined) {
    args.push("--effort", request.effort);
  }
  if (request.systemPrompt !== "") {
    args.push("--system-prompt", request.systemPrompt);
  }
  if (!request.toolsEnabled) {
    args.push("--tools", "", "--strict-mcp-config");
    return { args, conversation: oneShotConversation(request.prompt, parseLine) };
  }
  if (mcp === undefined) {
    args.push("--dangerously-skip-permissions");
    return { args, conversation: oneShotConversation(request.prompt, parseLine) };
  }
  args.push("--mcp-config", mcpConfig(mcp.url), "--dangerously-skip-permissions");
  const env = { ...mcp.env, MCP_TOOL_TIMEOUT: MCP_TOOL_TIMEOUT_MS };
  return { args, conversation: oneShotConversation(request.prompt, parseLine), env };
};

const adapter: CliAdapter = {
  id: PROVIDER_ID,
  name: "Claude CLI",
  models: [
    toDefaultCliModel(PROVIDER_ID, getBuiltinModel("anthropic", "claude-opus-5-5")),
    toCliModel(PROVIDER_ID, getBuiltinModel("anthropic", "claude-fable-5-2"), "fable"),
    toCliModel(PROVIDER_ID, getBuiltinModel("anthropic", "claude-opus-5-5"), "opus"),
    toCliModel(PROVIDER_ID, getBuiltinModel("anthropic", "claude-sonnet-5-5"), "sonnet"),
    toCliModel(PROVIDER_ID, getBuiltinModel("anthropic", "claude-haiku-5-5"), "haiku"),
    ...getBuiltinModels("anthropic").map((model) => toCliModel(PROVIDER_ID, model)),
  ],
  supportsMcp: true,
  invocation,
};

export const claudeCliProvider = (options: CliProviderOptions) =>
  createCliProvider(adapter, options);
