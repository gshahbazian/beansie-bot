import { defineExtension } from "@earendil-works/pi-durable";
import { Effect, Schema } from "effect";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";

import { getPrompt } from "../prompts.ts";
import { toolRunner, textResult, toPiTool } from "../runtime/harness-tool.ts";
import { BrowseService } from "./client.ts";
import type { HarnessTool } from "../runtime/harness-tool.ts";

const Text = Schema.String.check(Schema.isPattern(/\S/u, { expected: "non-blank text" }));

const ToolsArgs = Schema.Struct({});

const CallArgs = Schema.Struct({
  tool: Text,
  arguments: Schema.optional(Schema.JsonObject),
  timeoutSeconds: Schema.optional(Schema.Number),
});

const decodeToolsArgs = Schema.decodeUnknownEffect(ToolsArgs);
const decodeCallArgs = Schema.decodeUnknownEffect(CallArgs);

const toolsParameters = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

const callParameters = {
  type: "object",
  properties: {
    tool: { type: "string", description: "OpenCode Browse tool name from browse_tools" },
    arguments: {
      type: "object",
      description: "Arguments for the tool, matching its input schema",
      additionalProperties: true,
    },
    timeoutSeconds: {
      type: "integer",
      minimum: 1,
      maximum: 300,
      description: "How long to wait for the tool, including any login or 2FA handoff",
    },
  },
  required: ["tool"],
  additionalProperties: false,
} as const;

const toMessage = Effect.mapError(({ message }: { readonly message: string }) => message);

export const browseTools = Effect.gen(function* () {
  const browse = yield* BrowseService;
  const runTool = yield* toolRunner;

  const listTools: HarnessTool = {
    name: "browse_tools",
    description: getPrompt("tools/browse-tools"),
    parameters: toolsParameters,
    replay: "safe",
    run: (args, context) =>
      runTool(
        decodeToolsArgs(args).pipe(
          Effect.mapError(() => "Expected {}."),
          Effect.flatMap(() => browse.listTools().pipe(toMessage)),
          Effect.map((tools) => textResult(JSON.stringify(tools, null, 2))),
        ),
        context,
      ),
  };

  const callTool: HarnessTool = {
    name: "browse_call",
    description: getPrompt("tools/browse-call"),
    parameters: callParameters,
    replay: "unsafe",
    sequential: true,
    run: (args, context) =>
      runTool(
        decodeCallArgs(args).pipe(
          Effect.mapError(
            () => "Expected { tool: string, arguments?: object, timeoutSeconds?: 1-300 }.",
          ),
          Effect.flatMap((options) => browse.callTool(options).pipe(toMessage)),
          Effect.map((output): ToolExecutionResult => ({ output: [...output], isError: false })),
        ),
        context,
      ),
  };

  return [listTools, callTool];
});

export const browseExtension = Effect.map(browseTools, (tools) =>
  defineExtension({ name: "browse", tools: tools.map(toPiTool) }),
);
