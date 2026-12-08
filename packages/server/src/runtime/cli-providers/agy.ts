import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { Option, Schema } from "effect";

import {
  CliEvent,
  createCliProvider,
  modelArgs,
  OptionalCount,
  OptionalText,
  toCliModel,
  toDefaultCliModel,
  withSystemBlock,
} from "./shared.ts";
import type { CliAdapter, CliProviderOptions, CliRequest } from "./shared.ts";

const PROVIDER_ID = "cli-agy";

const NON_TOOL_STEPS: ReadonlySet<string> = new Set([
  "user_input",
  "system_message",
  "error_message",
]);

const AgyStep = Schema.Struct({
  step_type: Schema.String,
  step_index: OptionalCount,
  state: OptionalText,
  text_delta: OptionalText,
  thought_delta: OptionalText,
  tool_name: OptionalText,
});

const AgyUsage = Schema.Struct({
  input_tokens: OptionalCount,
  output_tokens: OptionalCount,
  thinking_tokens: OptionalCount,
  cache_read_tokens: OptionalCount,
  total_tokens: OptionalCount,
});

const AgyResult = Schema.Struct({
  status: OptionalText,
  response: OptionalText,
  error: OptionalText,
  usage: Schema.optional(Schema.NullOr(AgyUsage)),
});

const AgyLine = Schema.Union([
  Schema.Struct({ event: Schema.Literal("step_update"), step_update: AgyStep }),
  Schema.Struct({ event: Schema.Literal("result"), result: AgyResult }),
]);

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(AgyLine));

const toStepEvents = (step: typeof AgyStep.Type): ReadonlyArray<CliEvent> => {
  if (NON_TOOL_STEPS.has(step.step_type)) {
    return [];
  }
  if (step.step_type !== "agent_response") {
    const callId = step.step_index?.toString();
    return [CliEvent.ToolUse({ callId, name: step.tool_name ?? step.step_type, detail: "" })];
  }
  const events = [
    CliEvent.ThinkingDelta({ text: step.thought_delta ?? "" }),
    CliEvent.TextDelta({ text: step.text_delta ?? "" }),
  ];
  return step.state === "DONE" ? [...events, CliEvent.BlockEnd()] : events;
};

const toOutcome = (result: typeof AgyResult.Type) => {
  if (result.status === "SUCCESS") {
    return CliEvent.Finished({ reason: "stop", text: result.response ?? "" });
  }
  const status = result.status ?? "no status";
  return CliEvent.Failed({ message: result.error ?? `Antigravity CLI ended with ${status}` });
};

const toUsage = (usage: typeof AgyUsage.Type) => {
  const output = usage.output_tokens ?? 0;
  const cacheRead = usage.cache_read_tokens ?? 0;
  const total = usage.total_tokens ?? (usage.input_tokens ?? 0) + output;
  return CliEvent.UsageReported({
    usage: {
      input: Math.max(0, total - output - cacheRead),
      output,
      cacheRead,
      cacheWrite: 0,
      reasoning: usage.thinking_tokens ?? 0,
    },
  });
};

const toResultEvents = (result: typeof AgyResult.Type): ReadonlyArray<CliEvent> => {
  const outcome = toOutcome(result);
  return result.usage ? [toUsage(result.usage), outcome] : [outcome];
};

const parseLine = (text: string): ReadonlyArray<CliEvent> =>
  Option.match(decodeLine(text), {
    onNone: () => [],
    onSome: (line) => {
      if (line.event === "result") {
        return toResultEvents(line.result);
      }
      return toStepEvents(line.step_update);
    },
  });

const invocation = (request: CliRequest) => {
  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    ...modelArgs(request),
  ];
  if (request.effort !== undefined) {
    args.push("--effort", request.effort);
  }
  if (request.toolsEnabled) {
    args.push("--mode", "auto", "--dangerously-skip-permissions");
  } else {
    args.push("--sandbox");
  }
  const message = { role: "user", content: withSystemBlock(request) };
  return { args: [...args, "-p="], stdin: `${JSON.stringify({ event: "user", message })}\n` };
};

const adapter: CliAdapter = {
  id: PROVIDER_ID,
  name: "Antigravity CLI",
  models: [
    toDefaultCliModel(PROVIDER_ID, getBuiltinModel("google", "gemini-4-neon")),
    toCliModel(PROVIDER_ID, getBuiltinModel("google", "gemini-4-neon")),
    toCliModel(PROVIDER_ID, getBuiltinModel("google", "gemini-4-carbon")),
    toCliModel(PROVIDER_ID, getBuiltinModel("google", "gemini-4-hydrogen")),
    toCliModel(PROVIDER_ID, getBuiltinModel("anthropic", "claude-opus-5-5")),
    toCliModel(PROVIDER_ID, getBuiltinModel("anthropic", "claude-sonnet-5-5")),
  ],
  invocation,
  parseLine,
};

export const agyCliProvider = (options: CliProviderOptions) => createCliProvider(adapter, options);
