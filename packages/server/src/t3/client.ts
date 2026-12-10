import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError, ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Redacted,
  Schema,
  Semaphore,
} from "effect";

import { AppConfig } from "../config.ts";

const DEFAULT_TIMEOUT = "30 seconds";
const CLIENT_INFO = { name: "beansie-bot", version: "1.0.0" };
const STALE_SESSION_STATUS = 404;
const UNAUTHORIZED_STATUS = 401;
const DEFAULT_READ_LIMIT = 10;
const MAX_CHARS_PER_ITEM = 4000;
const TERMINATE_TIMEOUT = "2 seconds";
const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);
const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);
export const T3_NOT_CONFIGURED =
  "T3 Code is not configured: set T3_MCP_URL (or t3.mcpUrl) to the MCP URL from T3 Code's Cmd+K -> Use T3 Code in another app (MCP).";

export class T3CodeError extends Schema.TaggedError<T3CodeError>()("T3CodeError", {
  reason: Schema.Literals([
    "disabled",
    "connection_failed",
    "tool_failed",
    "invalid_output",
    "timeout",
  ]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const NullableString = Schema.NullOr(Schema.String);

const ProjectListOutput = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({ id: Schema.String, title: Schema.String, workspaceRoot: Schema.String }),
  ),
  nextCursor: Schema.optional(Schema.NullOr(Schema.Number)),
});

const LaunchOutput = Schema.Struct({
  threadId: Schema.String,
  title: Schema.optional(Schema.String),
  link: Schema.String,
});

const SendOutput = Schema.Struct({
  threadId: Schema.String,
  runId: Schema.optional(NullableString),
  status: Schema.optional(Schema.String),
  delivery: Schema.optional(Schema.String),
});

const InterruptOutput = Schema.Struct({
  runId: Schema.optional(NullableString),
  status: Schema.optional(Schema.String),
});

const ReadOutput = Schema.Struct({
  thread: Schema.Struct({
    threadId: Schema.String,
    title: Schema.String,
    link: Schema.String,
    status: Schema.String,
    latestRunId: Schema.optional(NullableString),
    activeRunId: Schema.optional(NullableString),
    branch: Schema.optional(NullableString),
    worktreePath: Schema.optional(NullableString),
    pendingRequestCount: Schema.optional(Schema.Number),
    updatedAt: Schema.optional(Schema.String),
  }),
  items: Schema.Array(
    Schema.Struct({
      position: Schema.Number,
      type: Schema.String,
      createdBy: Schema.optional(Schema.String),
      runId: Schema.optional(NullableString),
      text: Schema.optional(NullableString),
      textTruncated: Schema.optional(Schema.Boolean),
    }),
  ),
});

const ToolFailure = Schema.fromJsonString(Schema.Struct({ message: Schema.String }));

export interface T3Project {
  readonly projectId: string;
  readonly name: string;
  readonly path: string;
}

export interface T3ProjectPage {
  readonly projects: ReadonlyArray<T3Project>;
  readonly nextCursor: number | null;
}

type JsonValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<JsonValue>
  | { readonly [key: string]: JsonValue };

type ToolArgs = { readonly [key: string]: JsonValue };

type WorkspaceStrategy = {
  type: "worktree";
  baseRef: string;
  startFromOrigin: boolean;
  branch?: string;
};

type LaunchArgs = {
  title: string;
  clientRequestId: string;
  projectId?: string;
  scratch?: boolean;
  message?: string;
  modelSelection?: { model: string; instanceId?: string };
  workspaceStrategy?: WorkspaceStrategy;
};

type InterruptArgs = { threadId: string; clientRequestId: string; reason?: string };

export interface T3ModelSelection {
  readonly instanceId?: string;
  readonly model: string;
}

export interface T3LaunchOptions {
  readonly projectId?: string | undefined;
  readonly scratch?: boolean | undefined;
  readonly title: string;
  readonly message?: string | undefined;
  readonly worktree?: string | undefined;
  readonly branch?: string | undefined;
  readonly modelSelection?: T3ModelSelection | undefined;
  readonly clientRequestId?: string | undefined;
}

export interface T3LaunchResult {
  readonly threadId: string;
  readonly title: string;
  readonly link: string;
}

export type T3SendMode = "auto" | "queue" | "steer" | "restart";

export interface T3SendResult {
  readonly threadId: string;
  readonly runId: string | null;
  readonly status: string | null;
  readonly delivery: string | null;
}

export interface T3ThreadMessage {
  readonly position: number;
  readonly role: "user" | "assistant" | "system";
  readonly runId: string | null;
  readonly text: string;
  readonly truncated: boolean;
}

export interface T3ThreadView {
  readonly thread: {
    readonly threadId: string;
    readonly title: string;
    readonly link: string;
    readonly status: string;
    readonly activeRunId: string | null;
    readonly branch: string | null;
    readonly worktreePath: string | null;
    readonly pendingRequestCount: number;
    readonly updatedAt: string | null;
  };
  readonly messages: ReadonlyArray<T3ThreadMessage>;
}

export interface T3InterruptResult {
  readonly threadId: string;
  readonly runId: string | null;
  readonly status: string | null;
}

export interface T3CodeOptions {
  readonly mcpUrl: string | undefined;
  readonly mcpToken?: Redacted.Redacted | undefined;
  readonly timeout?: Duration.Input;
}

const MARKDOWN_LINK = /^\[.*\]\((?<url>[^)\s]+)\)$/su;
const AUTOLINK = /^<(?<url>[^>\s]+)>$/u;

export const linkUrl = (link: string) => {
  const trimmed = link.trim();
  return MARKDOWN_LINK.exec(trimmed)?.groups?.url ?? AUTOLINK.exec(trimmed)?.groups?.url ?? trimmed;
};

export const launchConflict = (options: {
  readonly projectId?: string | undefined;
  readonly scratch?: boolean | undefined;
  readonly worktree?: string | undefined;
  readonly branch?: string | undefined;
}) => {
  if (
    options.scratch === true &&
    (options.projectId !== undefined || options.worktree !== undefined)
  ) {
    return "scratch cannot be combined with a project or a worktree.";
  }
  if (options.branch !== undefined && options.worktree === undefined) {
    return "branch needs a worktree base (branch, tag, or commit).";
  }
  return undefined;
};

const fail = (reason: T3CodeError["reason"], message: string, cause?: unknown) =>
  Effect.fail(new T3CodeError({ reason, message, cause }));

const isStaleSession = (cause: unknown) =>
  cause instanceof StreamableHTTPError && cause.code === STALE_SESSION_STATUS;

const errorCode = (cause: unknown): string | undefined => {
  if (typeof cause !== "object" || cause === null || !("code" in cause)) {
    return undefined;
  }
  return typeof cause.code === "string" ? cause.code : undefined;
};

const isNetworkReset = (cause: unknown): boolean => {
  const code = errorCode(cause);
  if (code !== undefined && NETWORK_ERROR_CODES.has(code)) {
    return true;
  }
  return cause instanceof Error && cause.cause !== undefined && isNetworkReset(cause.cause);
};

const isTimeoutCause = (cause: unknown): boolean => {
  if (cause instanceof Error && cause.name === "TimeoutError") {
    return true;
  }
  const code = errorCode(cause);
  if (code !== undefined && TIMEOUT_ERROR_CODES.has(code)) {
    return true;
  }
  return cause instanceof Error && cause.cause !== undefined && isTimeoutCause(cause.cause);
};

const isStreamDisconnect = (error: Error) =>
  error.message.startsWith("SSE stream disconnected:") ||
  error.message.startsWith("Maximum reconnection attempts");

const isConnectionClosed = (cause: unknown) =>
  cause instanceof McpError && cause.code === Number(ErrorCode.ConnectionClosed);

const isTransportFailure = (cause: unknown) =>
  !(cause instanceof McpError) || isConnectionClosed(cause);

const isRetryable = (cause: unknown) =>
  !isTimeoutCause(cause) &&
  (isStaleSession(cause) ||
    cause instanceof TypeError ||
    isConnectionClosed(cause) ||
    isNetworkReset(cause));

const describeCause = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const connectionFailure = (operation: string, cause: unknown) => {
  if (cause instanceof StreamableHTTPError && cause.code === UNAUTHORIZED_STATUS) {
    return new T3CodeError({
      reason: "connection_failed",
      message: `T3 Code rejected the MCP token during ${operation}: check T3_MCP_TOKEN.`,
      cause,
    });
  }
  return new T3CodeError({
    reason: "connection_failed",
    message: `Could not reach T3 Code during ${operation}: ${describeCause(cause)}`,
    cause,
  });
};

const roleOf = (item: { readonly type: string; readonly createdBy?: string | undefined }) => {
  if (item.type === "assistant_message") {
    return "assistant" as const;
  }
  return item.createdBy === "system" ? ("system" as const) : ("user" as const);
};

const launchArgs = (options: T3LaunchOptions) => {
  const args: LaunchArgs = {
    title: options.title,
    clientRequestId: options.clientRequestId ?? randomUUID(),
  };
  if (options.projectId !== undefined) {
    args.projectId = options.projectId;
  }
  if (options.scratch === true) {
    args.scratch = true;
  }
  if (options.message !== undefined) {
    args.message = options.message;
  }
  if (options.modelSelection !== undefined) {
    const { instanceId, model } = options.modelSelection;
    args.modelSelection = instanceId === undefined ? { model } : { instanceId, model };
  }
  if (options.worktree !== undefined) {
    const strategy: WorkspaceStrategy = {
      type: "worktree",
      baseRef: options.worktree,
      startFromOrigin: true,
    };
    if (options.branch !== undefined) {
      strategy.branch = options.branch;
    }
    args.workspaceStrategy = strategy;
  }
  return args;
};

const interruptArgs = (options: {
  readonly threadId: string;
  readonly reason?: string | undefined;
}) => {
  const args: InterruptArgs = { threadId: options.threadId, clientRequestId: randomUUID() };
  if (options.reason !== undefined) {
    args.reason = options.reason;
  }
  return args;
};

interface Connection {
  readonly client: Client;
  readonly transport: StreamableHTTPClientTransport;
}

const closeConnection = ({ client }: Connection) =>
  Effect.promise(() => client.close().catch(() => undefined));

const terminateConnection = (connection: Connection) =>
  Effect.promise(() => connection.transport.terminateSession().catch(() => undefined)).pipe(
    Effect.timeoutOption(TERMINATE_TIMEOUT),
    Effect.andThen(closeConnection(connection)),
  );

const parseUrl = (mcpUrl: string) => {
  try {
    const url = new URL(mcpUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
};

const validateLaunch = (options: T3LaunchOptions) => {
  const conflict = launchConflict(options);
  if (conflict !== undefined) {
    return fail("tool_failed", conflict);
  }
  if (options.scratch !== true && options.projectId === undefined) {
    return fail("tool_failed", "Pass a projectId, or scratch: true for a project-free thread.");
  }
  return Effect.void;
};

const decodePayload = <S extends Schema.Top & { readonly DecodingServices: never }>(
  tool: string,
  schema: S,
  result: unknown,
) =>
  Effect.gen(function* () {
    const { content, structuredContent, isError } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        content: Schema.optional(
          Schema.Array(
            Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
          ),
        ),
        structuredContent: Schema.optional(Schema.Unknown),
        isError: Schema.optional(Schema.Boolean),
      }),
    )(result).pipe(
      Effect.mapError(
        (cause) =>
          new T3CodeError({
            reason: "invalid_output",
            message: `${tool} returned an unexpected result: ${cause.message}`,
            cause,
          }),
      ),
    );
    const text = content?.find((block) => block.text !== undefined)?.text ?? "";
    if (isError === true) {
      const detail = Option.match(Schema.decodeUnknownOption(ToolFailure)(text), {
        onNone: () => text || "The tool call failed.",
        onSome: ({ message }) => message,
      });
      return yield* fail("tool_failed", `${tool} failed: ${detail}`);
    }
    const payload =
      structuredContent === undefined || structuredContent === null
        ? Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text)
        : Schema.decodeUnknownEffect(schema)(structuredContent);
    return yield* payload.pipe(
      Effect.mapError(
        (cause) =>
          new T3CodeError({
            reason: "invalid_output",
            message: `${tool} returned an unexpected payload: ${cause.message}`,
            cause,
          }),
      ),
    );
  });

const makeT3Code = Effect.fnUntraced(function* ({
  mcpUrl,
  mcpToken,
  timeout = DEFAULT_TIMEOUT,
}: T3CodeOptions) {
  const url = mcpUrl === undefined ? undefined : parseUrl(mcpUrl);
  if (url === undefined) {
    const unavailable = () =>
      mcpUrl === undefined
        ? fail("disabled", T3_NOT_CONFIGURED)
        : fail("connection_failed", "t3.mcpUrl must be an http:// or https:// URL.");
    return {
      enabled: mcpUrl !== undefined,
      listProjects: unavailable,
      launchThread: unavailable,
      sendThread: unavailable,
      readThread: unavailable,
      interruptThread: unavailable,
    };
  }

  const headers: Record<string, string> =
    mcpToken === undefined ? {} : { Authorization: `Bearer ${Redacted.value(mcpToken)}` };
  const timeoutMs = Duration.toMillis(Duration.fromInputUnsafe(timeout));
  const lock = yield* Semaphore.make(1);
  let current: Connection | undefined;
  let closed = false;

  const dropClient = (connection: Connection) =>
    Effect.suspend(() => {
      if (current === connection) {
        current = undefined;
      }
      return closeConnection(connection);
    });

  yield* Effect.addFinalizer(() =>
    lock.withPermit(
      Effect.suspend(() => {
        closed = true;
        const connection = current;
        current = undefined;
        return connection === undefined ? Effect.void : terminateConnection(connection);
      }),
    ),
  );

  const openConnection = Effect.suspend(() => {
    const connection: Connection = {
      client: new Client(CLIENT_INFO),
      transport: new StreamableHTTPClientTransport(url, { requestInit: { headers } }),
    };
    connection.client.onerror = (error) => {
      if (!isStreamDisconnect(error)) {
        return;
      }
      if (current === connection) {
        current = undefined;
      }
      void connection.client.close().catch(() => undefined);
    };
    return Effect.tryPromise({
      try: (signal) =>
        connection.client.connect(connection.transport, { signal, timeout: timeoutMs }),
      catch: (cause) => connectionFailure("connect", cause),
    }).pipe(
      Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : closeConnection(connection))),
      Effect.as(connection),
    );
  });

  const connect = lock.withPermit(
    Effect.suspend(() => {
      if (closed) {
        return fail("connection_failed", "T3 Code's MCP client is shutting down.");
      }
      if (current !== undefined) {
        return Effect.succeed(current);
      }
      return openConnection.pipe(
        Effect.tap((connection) =>
          Effect.sync(() => {
            current = connection;
          }),
        ),
      );
    }),
  );

  const callFailure = (tool: string, connection: Connection, cause: unknown) => {
    if (cause instanceof Error && cause.name === "ZodError") {
      return fail(
        "invalid_output",
        `${tool} returned an unexpected result: ${cause.message}`,
        cause,
      );
    }
    if (!isTransportFailure(cause)) {
      return fail("tool_failed", `${tool} failed: ${describeCause(cause)}`, cause);
    }
    const failure = isStaleSession(cause)
      ? new T3CodeError({
          reason: "connection_failed",
          message: `T3 Code's MCP session expired during ${tool}.`,
          cause,
        })
      : connectionFailure(tool, cause);
    return dropClient(connection).pipe(Effect.andThen(Effect.fail(failure)));
  };

  const attempt = (tool: string, args: ToolArgs) =>
    Effect.gen(function* () {
      const connection = yield* connect;
      return yield* Effect.tryPromise({
        try: (signal) =>
          connection.client.request(
            { method: "tools/call", params: { name: tool, arguments: args } },
            ResultSchema,
            {
              signal,
              timeout: timeoutMs * 2,
            },
          ),
        catch: (error) => error,
      }).pipe(Effect.catch((error) => callFailure(tool, connection, error)));
    });

  const call = <S extends Schema.Top & { readonly DecodingServices: never }>(
    tool: string,
    schema: S,
    args: ToolArgs,
    timeoutMessage = `${tool} timed out.`,
  ) =>
    attempt(tool, args).pipe(
      Effect.catchIf(
        (error) => isRetryable(error.cause),
        () => attempt(tool, args),
      ),
      Effect.flatMap((result) => decodePayload(tool, schema, result)),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => fail("timeout", timeoutMessage),
      }),
    );

  const listProjects = (options: { readonly limit?: number; readonly cursor?: number } = {}) =>
    call("t3_project_list", ProjectListOutput, { ...options }).pipe(
      Effect.map(({ projects, nextCursor }): T3ProjectPage => ({
        projects: projects.map(({ id, title, workspaceRoot }) => ({
          projectId: id,
          name: title,
          path: workspaceRoot,
        })),
        nextCursor: nextCursor ?? null,
      })),
    );

  const launchThread = (options: T3LaunchOptions) =>
    validateLaunch(options).pipe(
      Effect.andThen(
        call(
          "t3_thread_launch",
          LaunchOutput,
          launchArgs(options),
          "t3_thread_launch timed out, so the thread may or may not have started. Check T3 Code before trying again.",
        ),
      ),
      Effect.map(({ threadId, title, link }): T3LaunchResult => ({
        threadId,
        title: title ?? options.title,
        link: linkUrl(link),
      })),
    );

  const sendThread = (options: {
    readonly threadId: string;
    readonly message: string;
    readonly mode?: T3SendMode | undefined;
  }) =>
    call("t3_thread_send", SendOutput, {
      threadId: options.threadId,
      message: options.message,
      mode: options.mode ?? "auto",
      clientRequestId: randomUUID(),
    }).pipe(
      Effect.map(({ threadId, runId, status, delivery }): T3SendResult => ({
        threadId,
        runId: runId ?? null,
        status: status ?? null,
        delivery: delivery ?? null,
      })),
    );

  const readThread = (options: {
    readonly threadId: string;
    readonly limit?: number | undefined;
  }) =>
    call("t3_thread_read", ReadOutput, {
      threadId: options.threadId,
      view: "messages",
      limit: options.limit ?? DEFAULT_READ_LIMIT,
      maxCharsPerItem: MAX_CHARS_PER_ITEM,
    }).pipe(
      Effect.map(({ thread, items }): T3ThreadView => ({
        thread: {
          threadId: thread.threadId,
          title: thread.title,
          link: linkUrl(thread.link),
          status: thread.status,
          activeRunId: thread.activeRunId ?? null,
          branch: thread.branch ?? null,
          worktreePath: thread.worktreePath ?? null,
          pendingRequestCount: thread.pendingRequestCount ?? 0,
          updatedAt: thread.updatedAt ?? null,
        },
        messages: items
          .filter(({ type }) => type === "user_message" || type === "assistant_message")
          .map((item) => ({
            position: item.position,
            role: roleOf(item),
            runId: item.runId ?? null,
            text: item.text ?? "",
            truncated: item.textTruncated === true,
          }))
          .toSorted((left, right) => left.position - right.position),
      })),
    );

  const interruptThread = (options: {
    readonly threadId: string;
    readonly reason?: string | undefined;
  }) =>
    call("t3_thread_interrupt", InterruptOutput, interruptArgs(options)).pipe(
      Effect.map(({ runId, status }): T3InterruptResult => ({
        threadId: options.threadId,
        runId: runId ?? null,
        status: status ?? null,
      })),
    );

  return { enabled: true, listProjects, launchThread, sendThread, readThread, interruptThread };
});

export class T3CodeService extends Context.Service<
  T3CodeService,
  {
    readonly enabled: boolean;
    readonly listProjects: (options?: {
      readonly limit?: number;
      readonly cursor?: number;
    }) => Effect.Effect<T3ProjectPage, T3CodeError>;
    readonly launchThread: (options: T3LaunchOptions) => Effect.Effect<T3LaunchResult, T3CodeError>;
    readonly sendThread: (options: {
      readonly threadId: string;
      readonly message: string;
      readonly mode?: T3SendMode | undefined;
    }) => Effect.Effect<T3SendResult, T3CodeError>;
    readonly readThread: (options: {
      readonly threadId: string;
      readonly limit?: number | undefined;
    }) => Effect.Effect<T3ThreadView, T3CodeError>;
    readonly interruptThread: (options: {
      readonly threadId: string;
      readonly reason?: string | undefined;
    }) => Effect.Effect<T3InterruptResult, T3CodeError>;
  }
>()("@beansie/server/t3/T3CodeService") {
  static readonly layerWith = (options: T3CodeOptions) =>
    Layer.effect(T3CodeService, makeT3Code(options));

  static readonly layer = Layer.unwrap(
    Effect.map(AppConfig, ({ t3 }) =>
      T3CodeService.layerWith({ mcpUrl: t3.mcpUrl, mcpToken: t3.mcpToken }),
    ),
  );
}
