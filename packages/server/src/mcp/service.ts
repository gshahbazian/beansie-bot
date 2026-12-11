import { randomBytes } from "node:crypto";
import {
  Clock,
  Context,
  Deferred,
  Effect,
  Layer,
  Option,
  Redacted,
  Result,
  Schedule,
  Schema,
} from "effect";
import { HttpServer } from "effect/http";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { Scope } from "effect";

import { browseTools } from "../browse/extension.ts";
import { errorForLog } from "../logging.ts";
import { memoryTools } from "../memory/extension.ts";
import { t3Tools } from "../t3/extension.ts";
import { schedulerTools } from "../watchers/scheduler-extension.ts";
import type { HarnessTool } from "../runtime/harness-tool.ts";
import type { TurnImage } from "../runtime/pi-durable.ts";

const TOKEN_BYTES = 32;
const ENDPOINT_TIMEOUT = "15 seconds";
const MCP_PATH = "/mcp";
const SCREENSHOT_TOOL = "browse_call";
const MAX_SUBMISSION_IMAGES = 4;
const MAX_SUBMISSION_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TTL_MS = 30 * 60 * 1000;
const IMAGE_SWEEP_INTERVAL = "5 minutes";
const MAX_CALL_ARGS_CHARS = 500;
const MAX_CALL_RESULT_CHARS = 1000;
const MAX_TURN_CONTEXT_CHARS = 8000;
const TRUNCATION_MARKER = "\n[truncated]";
const BEARER = /^Bearer\s+([0-9a-f]+)$/iu;
const IMAGE_EXTENSIONS = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
]);

export class BeansieMcpError extends Schema.TaggedError<BeansieMcpError>()("BeansieMcpError", {
  message: Schema.String,
}) {}

export type McpRequestId = string | number;

export interface CliTurnIdentity {
  readonly conversationId: string;
  readonly submissionIds: ReadonlyArray<string>;
}

export interface ActiveCliTurn extends CliTurnIdentity {
  readonly abortController: AbortController;
  readonly inFlight: Map<McpRequestId, AbortController>;
  readonly toolContext: ReturnType<typeof makeToolContext>;
  sawUnsafeToolCall: boolean;
}

export interface McpTurnHandle {
  readonly url: string;
  readonly env: { readonly BEANSIE_MCP_TOKEN: Redacted.Redacted<string> };
  readonly sawUnsafeToolCall: () => boolean;
  readonly readToolContext: () => string;
  readonly revoke: Effect.Effect<void>;
}

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: { readonly type: "object" };
}

export type McpContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

export interface McpToolOutput {
  readonly content: ReadonlyArray<McpContent>;
  readonly isError: boolean;
}

interface BufferedImage {
  readonly id: number;
  readonly extension: string;
  readonly mimeType: string;
  readonly data: Uint8Array;
}

interface ImageBucket {
  readonly images: Array<BufferedImage>;
  bytes: number;
  touchedAt: number;
}

const errorOutput = (text: string): McpToolOutput => ({
  content: [{ type: "text", text }],
  isError: true,
});

const toMcpContent = (block: TextContent | ImageContent): McpContent =>
  block.type === "text"
    ? { type: "text", text: block.text }
    : { type: "image", data: block.data, mimeType: block.mimeType };

const truncateContext = (text: string, limit: number) =>
  text.length <= limit ? text : text.slice(0, limit - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;

interface ToolContextCall {
  readonly header: string;
  readonly args: string;
  readonly marker: "Error:" | "Result:";
  readonly result: string;
}

const renderCall = ({ header, args, marker, result }: ToolContextCall, includeDetails: boolean) =>
  includeDetails
    ? `${header}
Arguments: ${args}
${marker} ${result}`
    : `${header}
${marker}`;

const omittedDetails = (count: number) => `[details omitted for ${count} beansie tool calls]`;
const omittedCalls = (count: number) => `[${count} more beansie tool calls omitted]`;

const makeToolContext = () => {
  const calls: Array<ToolContextCall> = [];

  const start = (name: string, args: unknown) => {
    const call: ToolContextCall = {
      header: `[beansie MCP tool ${name}]`,
      args: truncateContext(JSON.stringify(args) ?? "{}", MAX_CALL_ARGS_CHARS),
      marker: "Error:",
      result: "[cancelled before a result]",
    };
    const index = calls.push(call) - 1;
    return ({ content, isError }: McpToolOutput) => {
      const images = content.some((block) => block.type === "image") ? ["[image omitted]"] : [];
      const result = [
        ...images,
        ...content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
      ].join("\n");
      calls[index] = {
        ...call,
        marker: isError ? "Error:" : "Result:",
        result: truncateContext(result, MAX_CALL_RESULT_CHARS),
      };
    };
  };

  const read = () => {
    const rendered = calls.map((call) => ({
      full: renderCall(call, true),
      header: renderCall(call, false),
    }));
    const full = rendered.map((call) => call.full).join("\n\n");
    if (full.length <= MAX_TURN_CONTEXT_CHARS) {
      return full;
    }

    let remaining =
      MAX_TURN_CONTEXT_CHARS -
      omittedDetails(calls.length).length -
      omittedCalls(calls.length).length -
      2;
    const kept = [];
    for (const call of rendered) {
      const size = call.header.length + 2;
      if (size > remaining) {
        break;
      }
      kept.push(call);
      remaining -= size;
    }

    const detailLength = (call: (typeof rendered)[number]) => call.full.length - call.header.length;
    const detailed = new Set<(typeof rendered)[number]>();
    for (const call of kept.toSorted((left, right) => detailLength(left) - detailLength(right))) {
      const size = detailLength(call);
      if (size > remaining) {
        break;
      }
      detailed.add(call);
      remaining -= size;
    }

    const sections = kept.map((call) => (detailed.has(call) ? call.full : call.header));
    if (detailed.size < kept.length) {
      sections.push(omittedDetails(kept.length - detailed.size));
    }
    if (kept.length < calls.length) {
      sections.push(omittedCalls(calls.length - kept.length));
    }
    return sections.join("\n\n");
  };

  return { start, read };
};

const makeImageBuffer = () => {
  const buckets = new Map<string, ImageBucket>();
  let nextImageId = 0;

  const sweep = Effect.map(Clock.currentTimeMillis, (now) => {
    for (const [id, bucket] of buckets) {
      if (now - bucket.touchedAt > IMAGE_TTL_MS) {
        buckets.delete(id);
      }
    }
    return now;
  });

  const decode = (images: ReadonlyArray<ImageContent>) =>
    images.flatMap((image): ReadonlyArray<BufferedImage> => {
      const extension = IMAGE_EXTENSIONS.get(image.mimeType);
      if (extension === undefined) {
        return [];
      }
      nextImageId += 1;
      const data = new Uint8Array(Buffer.from(image.data, "base64"));
      return [{ id: nextImageId, extension, mimeType: image.mimeType, data }];
    });

  const store = Effect.fnUntraced(function* (
    submissionIds: ReadonlyArray<string>,
    images: ReadonlyArray<ImageContent>,
  ) {
    const now = yield* sweep;
    const decoded = decode(images);
    for (const id of submissionIds) {
      const bucket = buckets.get(id) ?? { images: [], bytes: 0, touchedAt: now };
      bucket.touchedAt = now;
      buckets.set(id, bucket);
      for (const image of decoded) {
        const isOverBudget =
          bucket.images.length >= MAX_SUBMISSION_IMAGES ||
          bucket.bytes + image.data.byteLength > MAX_SUBMISSION_IMAGE_BYTES;
        if (!isOverBudget) {
          bucket.bytes += image.data.byteLength;
          bucket.images.push(image);
        }
      }
    }
  });

  const drain = Effect.fnUntraced(function* (submissionIds: ReadonlyArray<string>) {
    yield* sweep;
    const seen = new Set<number>();
    const drained: Array<BufferedImage> = [];
    for (const id of new Set(submissionIds)) {
      for (const image of buckets.get(id)?.images ?? []) {
        if (!seen.has(image.id)) {
          seen.add(image.id);
          drained.push(image);
        }
      }
      buckets.delete(id);
    }
    return drained.map(({ extension, mimeType, data }, index): TurnImage => ({
      name: `screenshot-${index + 1}.${extension}`,
      mimeType,
      data,
    }));
  });

  return { store, drain, sweep };
};

const parseBearer = (authorization: string | undefined) => {
  const match = BEARER.exec(authorization?.trim() ?? "");
  return match?.[1]?.toLowerCase();
};

const makeService = Effect.gen(function* () {
  const tools: ReadonlyArray<HarnessTool> = [
    ...(yield* memoryTools),
    ...(yield* t3Tools),
    ...(yield* schedulerTools),
    ...(yield* browseTools),
  ];
  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  const endpoint = yield* Deferred.make<string>();
  const turns = new Map<string, ActiveCliTurn>();
  const images = makeImageBuffer();

  yield* images.sweep.pipe(
    Effect.repeat(Schedule.spaced(IMAGE_SWEEP_INTERVAL)),
    Effect.delay(IMAGE_SWEEP_INTERVAL),
    Effect.forkScoped,
  );

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const turn of turns.values()) {
        turn.abortController.abort();
      }
      turns.clear();
    }),
  );

  const registerTurn = Effect.fnUntraced(function* (identity: CliTurnIdentity) {
    const url = yield* Deferred.await(endpoint).pipe(
      Effect.timeoutOrElse({
        duration: ENDPOINT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new BeansieMcpError({ message: "The beansie MCP endpoint did not start in time" }),
          ),
      }),
    );
    const token = randomBytes(TOKEN_BYTES).toString("hex");
    const turn: ActiveCliTurn = {
      conversationId: identity.conversationId,
      submissionIds: [...identity.submissionIds],
      abortController: new AbortController(),
      inFlight: new Map(),
      toolContext: makeToolContext(),
      sawUnsafeToolCall: false,
    };
    const revoke = Effect.sync(() => {
      turns.delete(token);
      turn.abortController.abort();
    });
    yield* Effect.acquireRelease(
      Effect.sync(() => turns.set(token, turn)),
      () => revoke,
    );
    const handle: McpTurnHandle = {
      url,
      env: { BEANSIE_MCP_TOKEN: Redacted.make(token) },
      sawUnsafeToolCall: () => turn.sawUnsafeToolCall,
      readToolContext: turn.toolContext.read,
      revoke,
    };
    return handle;
  });

  const authenticate = (authorization: string | undefined) =>
    Effect.sync(() => {
      const token = parseBearer(authorization);
      return Option.fromUndefinedOr(token === undefined ? undefined : turns.get(token));
    });

  const listTools = () =>
    tools.map(({ name, description, parameters }): McpToolDescriptor => ({
      name,
      description,
      inputSchema: parameters,
    }));

  const executeTool = Effect.fnUntraced(function* (
    turn: ActiveCliTurn,
    tool: HarnessTool,
    args: unknown,
    signal: AbortSignal,
  ) {
    const { name } = tool;
    if (tool.replay === "unsafe") {
      turn.sawUnsafeToolCall = true;
    }
    const context = { conversationId: turn.conversationId, signal };
    const result = yield* Effect.tryPromise(() => tool.run(args, context)).pipe(Effect.result);
    if (Result.isFailure(result)) {
      if (signal.aborted) {
        return errorOutput(`${name} was cancelled.`);
      }
      yield* Effect.logWarning("A beansie MCP tool call failed", {
        tool: name,
        error: errorForLog(result.failure.cause),
      });
      return errorOutput(`${name} failed unexpectedly.`);
    }
    const { output = [], isError = false } = result.success;
    if (name === SCREENSHOT_TOOL && !isError) {
      const produced = output.filter((block) => block.type === "image");
      yield* images.store(turn.submissionIds, produced);
    }
    return { content: output.map(toMcpContent), isError } satisfies McpToolOutput;
  });

  const callTool = Effect.fnUntraced(function* (
    turn: ActiveCliTurn,
    name: string,
    args: unknown,
    signal: AbortSignal,
  ) {
    const tool = toolsByName.get(name);
    if (tool === undefined) {
      return errorOutput(`Unknown tool: ${name}`);
    }
    if (signal.aborted) {
      return errorOutput(`${name} was cancelled.`);
    }
    const record = turn.toolContext.start(name, args);
    const output = yield* executeTool(turn, tool, args, signal);
    if (!signal.aborted) {
      record(output);
    }
    return output;
  });

  const serving = (address: string) => Deferred.succeed(endpoint, `${address}${MCP_PATH}`);

  return {
    registerTurn,
    authenticate,
    listTools,
    callTool,
    drainImages: images.drain,
    serving,
  };
});

export class BeansieMcpService extends Context.Service<
  BeansieMcpService,
  {
    readonly registerTurn: (
      turn: CliTurnIdentity,
    ) => Effect.Effect<McpTurnHandle | undefined, BeansieMcpError, Scope.Scope>;
    readonly authenticate: (
      authorization: string | undefined,
    ) => Effect.Effect<Option.Option<ActiveCliTurn>>;
    readonly listTools: () => ReadonlyArray<McpToolDescriptor>;
    readonly callTool: (
      turn: ActiveCliTurn,
      name: string,
      args: unknown,
      signal: AbortSignal,
    ) => Effect.Effect<McpToolOutput>;
    readonly drainImages: (
      submissionIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<TurnImage>>;
    readonly serving: (address: string) => Effect.Effect<boolean>;
  }
>()("@beansie/server/mcp/BeansieMcpService") {
  static readonly layer = Layer.effect(BeansieMcpService, makeService);

  static readonly layerDisabled = Layer.succeed(BeansieMcpService, {
    registerTurn: () => Effect.succeed(undefined),
    authenticate: () => Effect.succeed(Option.none()),
    listTools: () => [],
    callTool: () => Effect.succeed(errorOutput("The beansie MCP bridge is disabled.")),
    drainImages: () => Effect.succeed([]),
    serving: () => Effect.succeed(false),
  });

  static readonly layerServing = Layer.effectDiscard(
    HttpServer.addressFormattedWith((address) =>
      Effect.flatMap(BeansieMcpService, (mcp) => mcp.serving(address)),
    ),
  );
}
