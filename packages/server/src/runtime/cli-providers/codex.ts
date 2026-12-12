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
  withSystemBlock,
} from "./shared.ts";
import type { McpTurnHandle } from "../../mcp/service.ts";
import type { AuthorizedCliRequest, CliAdapter, CliProviderOptions } from "./shared.ts";

const PROVIDER_ID = "cli-codex";
const MCP_TOOL_TIMEOUT_SECONDS = 310;

const mcpServerConfig = (url: string) =>
  `mcp_servers.beansie={url=${JSON.stringify(url)},bearer_token_env_var="BEANSIE_MCP_TOKEN",tool_timeout_sec=${MCP_TOOL_TIMEOUT_SECONDS}}`;

const NON_TOOL_ITEMS: ReadonlySet<string> = new Set(["todo_list", "error"]);

const CodexItem = Schema.Struct({
  type: Schema.String,
  id: OptionalText,
  text: OptionalText,
  command: OptionalText,
  server: OptionalText,
  tool: OptionalText,
  query: OptionalText,
  changes: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ path: Schema.String })))),
});

const CodexUsage = Schema.Struct({
  input_tokens: OptionalCount,
  cached_input_tokens: OptionalCount,
  cache_write_input_tokens: OptionalCount,
  output_tokens: OptionalCount,
  reasoning_output_tokens: OptionalCount,
});

const CodexLine = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["item.started", "item.completed"]),
    item: CodexItem,
  }),
  Schema.Struct({
    type: Schema.Literal("turn.completed"),
    usage: Schema.optional(Schema.NullOr(CodexUsage)),
  }),
  Schema.Struct({
    type: Schema.Literal("turn.failed"),
    error: Schema.optional(Schema.NullOr(Schema.Struct({ message: OptionalText }))),
  }),
  Schema.Struct({ type: Schema.Literal("error"), message: OptionalText }),
]);

type CodexItem = typeof CodexItem.Type;

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(CodexLine));

const describeTool = (item: CodexItem) => {
  switch (item.type) {
    case "command_execution":
      return { name: "shell", detail: item.command ?? "" };
    case "mcp_tool_call":
      return { name: item.tool ?? item.type, detail: item.server ?? "" };
    default: {
      const paths = (item.changes ?? []).map((change) => change.path).join(", ");
      return { name: item.type, detail: item.query ?? paths };
    }
  }
};

const toItemEvents = (item: CodexItem, completed: boolean): ReadonlyArray<CliEvent> => {
  if (item.type === "agent_message" || item.type === "reasoning") {
    if (!completed) {
      return [];
    }
    const text = item.text ?? "";
    const delta =
      item.type === "reasoning" ? CliEvent.ThinkingDelta({ text }) : CliEvent.TextDelta({ text });
    return [delta, CliEvent.BlockEnd()];
  }
  if (NON_TOOL_ITEMS.has(item.type)) {
    return [];
  }
  return [CliEvent.ToolUse({ callId: item.id ?? undefined, ...describeTool(item) })];
};

const toUsage = (usage: typeof CodexUsage.Type) => {
  const cacheRead = usage.cached_input_tokens ?? 0;
  const cacheWrite = usage.cache_write_input_tokens ?? 0;
  return CliEvent.UsageReported({
    usage: {
      input: Math.max(0, (usage.input_tokens ?? 0) - cacheRead - cacheWrite),
      output: usage.output_tokens ?? 0,
      cacheRead,
      cacheWrite,
      reasoning: usage.reasoning_output_tokens ?? 0,
    },
  });
};

const toEvents = (line: typeof CodexLine.Type): ReadonlyArray<CliEvent> => {
  switch (line.type) {
    case "item.started":
    case "item.completed":
      return toItemEvents(line.item, line.type === "item.completed");
    case "turn.completed": {
      const finished = CliEvent.Finished({ reason: "stop", text: "" });
      return line.usage ? [toUsage(line.usage), finished] : [finished];
    }
    case "turn.failed":
      return [CliEvent.Failed({ message: line.error?.message ?? "Codex CLI turn failed" })];
    case "error":
      return [CliEvent.Failed({ message: line.message ?? "Codex CLI reported an error" })];
  }
};

const parseLine = (text: string) =>
  Option.match(decodeLine(text), { onNone: () => [], onSome: toEvents });

const invocation = (request: AuthorizedCliRequest, mcp: McpTurnHandle | undefined) => {
  const args = [
    "exec",
    "--json",
    "--ephemeral",
    "--skip-git-repo-check",
    ...modelArgs(request),
    "-C",
    request.cwd,
  ];
  if (request.effort !== undefined) {
    args.push("-c", `model_reasoning_effort=${request.effort}`);
  }
  if (!request.toolsEnabled) {
    args.push("-s", "read-only");
    return {
      args: [...args, "-"],
      conversation: oneShotConversation(withSystemBlock(request), parseLine),
    };
  }
  args.push("--dangerously-bypass-approvals-and-sandbox");
  if (mcp === undefined) {
    return {
      args: [...args, "-"],
      conversation: oneShotConversation(withSystemBlock(request), parseLine),
    };
  }
  args.push("-c", mcpServerConfig(mcp.url));
  return {
    args: [...args, "-"],
    conversation: oneShotConversation(withSystemBlock(request), parseLine),
    env: { ...mcp.env },
  };
};

const adapter: CliAdapter = {
  id: PROVIDER_ID,
  name: "Codex CLI",
  models: [
    toDefaultCliModel(PROVIDER_ID, getBuiltinModel("openai-codex", "gpt-6.2-sol")),
    ...getBuiltinModels("openai-codex").map((model) => toCliModel(PROVIDER_ID, model)),
  ],
  supportsMcp: true,
  invocation,
};

export const codexCliProvider = (options: CliProviderOptions) =>
  createCliProvider(adapter, options);
