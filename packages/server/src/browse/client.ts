import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  CallToolResultSchema,
  ErrorCode,
  ListToolsResultSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import {
  Clock,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  Semaphore,
} from "effect";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { Stream } from "node:stream";

import { AppConfig } from "../config.ts";
import { errorForLog } from "../logging.ts";
import { redactSecrets } from "../redact.ts";
import { fitInputImage } from "../runtime/images.ts";

const CLIENT_INFO = { name: "beansie-bot", version: "1.0.0" };
const CONNECT_TIMEOUT = "15 seconds";
const LIST_TIMEOUT_MS = 30_000;
const MAX_BUFFER_SIZE = 32 * 1024 * 1024;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 300;
const MAX_STDERR_LINE = 2000;
const MAX_TEXT_CHARS = 20_000;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;
const IMAGE_EXTENSIONS = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
]);

export const BROWSE_NOT_CONFIGURED =
  "OpenCode Browse is not configured: set BROWSE_COMMAND (or browse.command) to the browse binary.";

export class BrowseError extends Schema.TaggedError<BrowseError>()("BrowseError", {
  reason: Schema.Literals(["disabled", "connection_failed", "tool_failed", "timeout"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface BrowseTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: unknown;
}

export interface BrowseHealth {
  readonly status: "disabled" | "idle" | "connected" | "error";
}

export interface BrowseCallOptions {
  readonly tool: string;
  readonly arguments?: Schema.JsonObject | undefined;
  readonly timeoutSeconds?: number | undefined;
}

export type BrowseOutput = ReadonlyArray<TextContent | ImageContent>;

export interface BrowseOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly timeoutSeconds: number;
  readonly dataDir: string;
}

interface Connection {
  readonly client: Client;
  readonly validators: Map<string, ReturnType<AjvJsonSchemaValidator["getValidator"]>>;
  tools: ReadonlyArray<BrowseTool> | undefined;
  closed: boolean;
}

type McpBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource";
      readonly resource: {
        readonly uri: string;
        readonly mimeType?: string | undefined;
        readonly text?: string;
        readonly blob?: string;
      };
    }
  | {
      readonly type: "resource_link";
      readonly uri: string;
      readonly name: string;
      readonly mimeType?: string | undefined;
    };

const fail = (reason: BrowseError["reason"], message: string, cause?: unknown) =>
  Effect.fail(new BrowseError({ reason, message, cause }));

const text = (value: string): TextContent => ({ type: "text", text: value });

const clip = (value: string) =>
  value.length <= MAX_TEXT_CHARS ? value : `${value.slice(0, MAX_TEXT_CHARS)}... (truncated)`;

const describeCause = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export const clampTimeoutSeconds = (seconds: number) =>
  Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, Math.round(seconds)));

const normalizeMimeType = (mimeType: string) => {
  const [base = ""] = mimeType.split(";", 1);
  return base.trim().toLowerCase();
};

const decodeBase64 = (data: string) => {
  const compact = data.replaceAll(/\s/gu, "");
  if (compact === "" || compact.length % 4 !== 0 || !BASE64.test(compact)) {
    return undefined;
  }
  return new Uint8Array(Buffer.from(compact, "base64"));
};

const base64Size = (data: string) => Math.floor((data.replaceAll(/\s/gu, "").length * 3) / 4);

const hostEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );

const hasCode = (cause: unknown, code: ErrorCode) =>
  cause instanceof McpError && cause.code === Number(code);

const callFailure = (tool: string, cause: unknown) => {
  if (hasCode(cause, ErrorCode.RequestTimeout)) {
    return new BrowseError({ reason: "timeout", message: `${tool} timed out.`, cause });
  }
  if (hasCode(cause, ErrorCode.ConnectionClosed) || !(cause instanceof McpError)) {
    const isInvalidResult = cause instanceof Error && cause.name === "ZodError";
    return new BrowseError({
      reason: isInvalidResult ? "tool_failed" : "connection_failed",
      message: `${tool} failed: ${describeCause(cause)}`,
      cause,
    });
  }
  return new BrowseError({
    reason: "tool_failed",
    message: `${tool} failed: ${describeCause(cause)}`,
    cause,
  });
};

const closeConnection = ({ client }: Connection) =>
  Effect.promise(() => client.close().catch(() => undefined));

const describeBlock = (block: McpBlock): string => {
  if (block.type === "text") {
    return clip(block.text);
  }
  if (block.type === "audio") {
    return `[audio ${block.mimeType}, ${base64Size(block.data)} bytes, not shown]`;
  }
  if (block.type === "resource_link") {
    return `[resource link: ${block.name} ${block.uri}]`;
  }
  if (block.type === "resource") {
    const { uri, mimeType, text: body, blob } = block.resource;
    if (body !== undefined) {
      return `[resource ${uri}]\n${clip(body)}`;
    }
    const size = blob === undefined ? 0 : base64Size(blob);
    return `[resource ${uri} (${mimeType ?? "binary"}), ${size} bytes, not shown]`;
  }
  return `[image ${block.mimeType}]`;
};

const makeBrowse = Effect.fnUntraced(function* (options: BrowseOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runFork = Effect.runForkWith(yield* Effect.context());
  const connectLock = yield* Semaphore.make(1);
  const callLock = yield* Semaphore.make(1);
  const artifactsDir = path.join(options.dataDir, "artifacts");
  let active: Connection | undefined;
  let hasFailed = false;
  let isShuttingDown = false;
  let callCounter = 0;

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      isShuttingDown = true;
      return connectLock.withPermit(
        Effect.suspend(() => {
          const connection = active;
          active = undefined;
          return connection === undefined ? Effect.void : closeConnection(connection);
        }),
      );
    }),
  );

  const emitStderrLine = (line: string) => {
    if (line.trim() === "") {
      return;
    }
    const stderr = redactSecrets(line.slice(0, MAX_STDERR_LINE));
    runFork(Effect.logInfo("OpenCode Browse stderr", { stderr }));
  };

  const drainStderr = (stream: Stream | null) => {
    if (stream === null) {
      return;
    }
    const decoder = new TextDecoder();
    let pending = "";
    stream.on("error", () => undefined);
    stream.on("data", (chunk: unknown) => {
      const piece = Buffer.isBuffer(chunk)
        ? decoder.decode(chunk, { stream: true })
        : String(chunk);
      pending += piece;
      const lines = pending.split(/\r?\n/u);
      pending = (lines.pop() ?? "").slice(0, MAX_STDERR_LINE);
      for (const line of lines) {
        emitStderrLine(line);
      }
    });
    stream.on("end", () => {
      emitStderrLine(pending + decoder.decode());
      pending = "";
    });
  };

  const schemaValidator = new AjvJsonSchemaValidator();

  const openConnection = Effect.suspend(() => {
    const transport = new StdioClientTransport({
      command: options.command,
      args: [...options.args],
      env: hostEnv(),
      stderr: "pipe",
      maxBufferSize: MAX_BUFFER_SIZE,
    });
    const connection: Connection = {
      client: new Client(CLIENT_INFO),
      validators: new Map(),
      tools: undefined,
      closed: false,
    };
    drainStderr(transport.stderr);
    connection.client.onclose = () => {
      connection.closed = true;
      if (active !== connection) {
        return;
      }
      active = undefined;
      if (isShuttingDown) {
        return;
      }
      hasFailed = true;
      runFork(Effect.logWarning("OpenCode Browse exited, the next browse call restarts it"));
    };
    return Effect.tryPromise({
      try: (signal) => connection.client.connect(transport, { signal }),
      catch: (cause) =>
        new BrowseError({
          reason: "connection_failed",
          message: `Could not start OpenCode Browse: ${describeCause(cause)}`,
          cause,
        }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: CONNECT_TIMEOUT,
        orElse: () => fail("connection_failed", "OpenCode Browse did not start within 15 seconds."),
      }),
      Effect.flatMap(() =>
        connection.closed
          ? fail("connection_failed", "OpenCode Browse exited during startup.")
          : Effect.succeed(connection),
      ),
      Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : closeConnection(connection))),
    );
  });

  const connect = connectLock.withPermit(
    Effect.suspend(() => {
      if (isShuttingDown) {
        return fail("connection_failed", "OpenCode Browse is shutting down.");
      }
      if (active !== undefined) {
        return Effect.succeed(active);
      }
      return openConnection.pipe(
        Effect.flatMap((connection) => {
          if (connection.closed) {
            return fail("connection_failed", "OpenCode Browse exited during startup.");
          }
          active = connection;
          hasFailed = false;
          return Effect.succeed(connection);
        }),
        Effect.tapError((error) =>
          Effect.sync(() => {
            hasFailed = true;
          }).pipe(
            Effect.andThen(
              Effect.logWarning("Could not start OpenCode Browse", errorForLog(error)),
            ),
          ),
        ),
      );
    }),
  );

  const fetchTools = Effect.fnUntraced(function* (connection: Connection) {
    const tools: Array<BrowseTool> = [];
    const validators = new Map<string, ReturnType<AjvJsonSchemaValidator["getValidator"]>>();
    let cursor: string | undefined;
    do {
      const params = cursor === undefined ? undefined : { cursor };
      const page = yield* Effect.tryPromise({
        try: (signal) =>
          connection.client.request({ method: "tools/list", params }, ListToolsResultSchema, {
            signal,
            timeout: LIST_TIMEOUT_MS,
          }),
        catch: (cause) => callFailure("tools/list", cause),
      });
      for (const tool of page.tools) {
        const listed: BrowseTool = { name: tool.name, inputSchema: tool.inputSchema };
        tools.push(
          tool.description === undefined ? listed : { ...listed, description: tool.description },
        );
        if (tool.outputSchema !== undefined) {
          const schema = Object.fromEntries(
            Object.entries(tool.outputSchema).filter(([, value]) => value !== undefined),
          );
          validators.set(tool.name, schemaValidator.getValidator(schema));
        }
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    connection.validators.clear();
    for (const [name, validate] of validators) {
      connection.validators.set(name, validate);
    }
    return tools;
  });

  const ensureTools = Effect.fnUntraced(function* (connection: Connection) {
    if (connection.tools !== undefined) {
      return connection.tools;
    }
    const tools = yield* fetchTools(connection);
    if (active === connection) {
      connection.tools = tools;
    }
    return tools;
  });

  const listTools = Effect.gen(function* () {
    const connection = yield* connect;
    return yield* ensureTools(connection);
  });

  const saveArtifact = (file: string, bytes: Uint8Array) =>
    fs.makeDirectory(artifactsDir, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(fs.writeFile(file, bytes, { mode: 0o600 })),
      Effect.as(`Screenshot saved to ${file}`),
      Effect.catch((error) =>
        Effect.logWarning("Could not save a browse screenshot", errorForLog(error)).pipe(
          Effect.as("The full-size screenshot could not be saved."),
        ),
      ),
    );

  const screenshot = Effect.fnUntraced(function* (
    block: { readonly data: string; readonly mimeType: string },
    stem: string,
    index: number,
  ) {
    const mimeType = normalizeMimeType(block.mimeType);
    const extension = IMAGE_EXTENSIONS.get(mimeType);
    if (extension === undefined) {
      return [text(`[image omitted: unsupported type ${mimeType || "unknown"}]`)];
    }
    const bytes = decodeBase64(block.data);
    if (bytes === undefined) {
      return [text("[image omitted: invalid base64 data]")];
    }
    const saved = yield* saveArtifact(
      path.join(artifactsDir, `${stem}-${index}.${extension}`),
      bytes,
    );
    const fitted = yield* fitInputImage(bytes, mimeType).pipe(Effect.option);
    if (Option.isNone(fitted)) {
      return [text(`${saved} The image could not be prepared for the model.`)];
    }
    if (fitted.value.kind === "omitted") {
      return [text(`${saved} ${fitted.value.note}`)];
    }
    const { image, notes } = fitted.value;
    const output: Array<TextContent | ImageContent> = [text([saved, ...notes].join(" "))];
    output.push({ type: "image", data: image.data, mimeType: image.mimeType });
    return output;
  });

  const toOutput = Effect.fnUntraced(function* (
    content: ReadonlyArray<McpBlock>,
    structuredContent: unknown,
  ) {
    const now = yield* Clock.currentTimeMillis;
    callCounter += 1;
    const stem = `${now}-${callCounter}-${randomBytes(3).toString("hex")}`;
    const output: Array<TextContent | ImageContent> = [];
    for (const [index, block] of content.entries()) {
      if (block.type === "image") {
        output.push(...(yield* screenshot(block, stem, index)));
        continue;
      }
      output.push(text(describeBlock(block)));
    }
    if (structuredContent !== undefined && structuredContent !== null) {
      const serialized = JSON.stringify(structuredContent);
      const alreadyIncluded = content.some(
        (block) => block.type === "text" && block.text.trim() === serialized,
      );
      if (!alreadyIncluded) {
        output.push(text(clip(serialized)));
      }
    }
    if (output.length === 0) {
      output.push(text("(no output)"));
    }
    return output;
  });

  const callTool = (call: BrowseCallOptions) =>
    callLock.withPermit(
      Effect.gen(function* () {
        const connection = yield* connect;
        if (connection.tools === undefined) {
          yield* ensureTools(connection).pipe(Effect.catch(() => Effect.void));
        }
        const seconds = clampTimeoutSeconds(call.timeoutSeconds ?? options.timeoutSeconds);
        const params = { name: call.tool, arguments: call.arguments ?? {} };
        const result = yield* Effect.tryPromise({
          try: (signal) =>
            connection.client.callTool(params, undefined, { timeout: seconds * 1000, signal }),
          catch: (cause) => callFailure(call.tool, cause),
        });
        const parsed = "content" in result ? CallToolResultSchema.safeParse(result) : undefined;
        if (parsed?.success !== true) {
          return yield* fail("tool_failed", `${call.tool} returned an unexpected result.`);
        }
        const content: ReadonlyArray<McpBlock> = parsed.data.content;
        if (parsed.data.isError === true) {
          const detail = content.map(describeBlock).join("\n") || "The tool call failed.";
          return yield* fail("tool_failed", `${call.tool} failed: ${detail}`);
        }
        const validator = connection.validators.get(call.tool);
        if (validator !== undefined) {
          if (parsed.data.structuredContent === undefined) {
            return yield* fail(
              "tool_failed",
              `${call.tool} has an output schema but did not return structured content.`,
            );
          }
          const checked = validator(parsed.data.structuredContent);
          if (!checked.valid) {
            return yield* fail(
              "tool_failed",
              `${call.tool} returned invalid structured output: ${checked.errorMessage ?? "schema validation failed"}`,
            );
          }
        }
        return yield* toOutput(content, parsed.data.structuredContent);
      }),
    );

  const getHealth = Effect.sync((): BrowseHealth => {
    if (active !== undefined) {
      return { status: "connected" };
    }
    return { status: hasFailed ? "error" : "idle" };
  });

  return { getHealth: () => getHealth, listTools: () => listTools, callTool };
});

const disabled = () => fail("disabled", BROWSE_NOT_CONFIGURED);

export class BrowseService extends Context.Service<
  BrowseService,
  {
    readonly getHealth: () => Effect.Effect<BrowseHealth>;
    readonly listTools: () => Effect.Effect<ReadonlyArray<BrowseTool>, BrowseError>;
    readonly callTool: (options: BrowseCallOptions) => Effect.Effect<BrowseOutput, BrowseError>;
  }
>()("@beansie/server/browse/BrowseService") {
  static readonly layerDisabled = Layer.succeed(BrowseService, {
    getHealth: () => Effect.succeed({ status: "disabled" }),
    listTools: disabled,
    callTool: disabled,
  });

  static readonly layerWith = (options: BrowseOptions) =>
    Layer.effect(BrowseService, makeBrowse(options));

  static readonly layer = Layer.unwrap(
    Effect.map(AppConfig, ({ browse, dataDir }) => {
      if (browse.command === undefined) {
        return BrowseService.layerDisabled;
      }
      return BrowseService.layerWith({
        command: browse.command,
        args: browse.args,
        timeoutSeconds: browse.timeoutSeconds,
        dataDir,
      });
    }),
  );
}
