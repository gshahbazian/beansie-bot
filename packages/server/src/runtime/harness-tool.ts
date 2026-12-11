import { defineTool } from "@earendil-works/pi-durable";
import { Effect } from "effect";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";

export interface HarnessToolContext {
  readonly conversationId: string;
  readonly signal: AbortSignal | undefined;
}

export interface HarnessTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: { readonly type: "object" };
  readonly replay: "safe" | "unsafe";
  readonly sequential?: true;
  readonly run: (args: unknown, context: HarnessToolContext) => Promise<ToolExecutionResult>;
}

export const textResult = (text: string, isError = false): ToolExecutionResult => ({
  output: [{ type: "text", text }],
  isError,
});

export const toolRunner = Effect.map(
  Effect.context<never>(),
  (services) =>
    (effect: Effect.Effect<ToolExecutionResult, string>, { signal }: HarnessToolContext) =>
      Effect.runPromiseWith(services)(
        effect.pipe(Effect.catch((error) => Effect.succeed(textResult(error, true)))),
        signal === undefined ? {} : { signal },
      ),
);

export const toPiTool = ({ run, sequential, ...tool }: HarnessTool) =>
  defineTool({
    ...tool,
    ...(sequential && { executionMode: "sequential" as const }),
    execute: (args: unknown, api, context) =>
      run(args, { conversationId: String(api.conversationId), signal: context.abortSignal }),
  });
