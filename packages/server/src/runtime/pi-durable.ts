import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  withoutAbortSignal,
} from "@earendil-works/chord/context";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  InboxDoc,
  LiveDoc,
  ToolResultEntry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import {
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  PubSub,
  Queue,
  Schema,
  Stream,
} from "effect";
import type { Context as ChordContext } from "@earendil-works/chord/context";
import type {
  AssistantMessage,
  Message,
  ModelThinkingLevel,
  ToolCall,
} from "@earendil-works/pi-ai";
import type {
  AgentChange,
  Conversation,
  ConversationId,
  ConversationView,
  EntryId,
  EntryRecord,
  Id,
  Report,
  Storage,
  SubmissionId,
  SubmissionRecord,
  UserInput,
} from "@earendil-works/pi-durable";
import type { Scope } from "effect";

import { AppConfig } from "../config.ts";
import { errorForLog } from "../logging.ts";
import { cliExtension } from "./cli-extension.ts";
import { CliStatusBus } from "./cli-providers/status.ts";
import { HostEnvironment } from "./host-env.ts";
import { BackendRouter, formatModelId } from "./models.ts";
import type { BackendError, ModelSelection } from "./models.ts";

const CLOSE_CONTEXT = withoutAbortSignal(BACKGROUND_CONTEXT);
const OWNERLESS = { kind: "ownerless" } as const;

export class PiDurableError extends Schema.TaggedError<PiDurableError>()("PiDurableError", {
  operation: Schema.String,
  reason: Schema.Literals([
    "session_not_found",
    "entry_not_found",
    "turn_aborted",
    "turn_failed",
    "harness_closed",
    "harness_failed",
  ]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface AgentOptions {
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly cwd?: string;
  readonly instructions?: string;
}

export interface CreateSessionOptions extends AgentOptions, ModelSelection {}

export interface ForkSessionOptions extends AgentOptions {
  readonly modelId?: string | undefined;
}

export interface TurnOptions {
  readonly requestId?: string;
}

export interface SessionMessage {
  readonly entryId: string;
  readonly message: Message;
}

export interface SessionInfo {
  readonly sessionId: string;
  readonly parentSessionId: string | null;
  readonly forkEntryId: string | null;
  readonly modelId: string | null;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly cwd: string;
  readonly busy: boolean;
  readonly messages: ReadonlyArray<SessionMessage>;
}

export type TurnEvent = Data.TaggedEnum<{
  readonly Accepted: { readonly entryId: string };
  readonly TextDelta: { readonly text: string };
  readonly ThinkingDelta: { readonly text: string };
  readonly ToolCall: {
    readonly callId: string;
    readonly name: string;
    readonly arguments: ToolCall["arguments"];
  };
  readonly ToolResult: {
    readonly callId: string;
    readonly name: string;
    readonly isError: boolean;
  };
  readonly CliToolUse: {
    readonly invocationId: string;
    readonly name: string;
    readonly detail: string;
  };
  readonly AttemptFailed: { readonly message: string };
  readonly Completed: { readonly entryId: string; readonly text: string };
}>;

export const TurnEvent = Data.taggedEnum<TurnEvent>();

const LiveTurn = Schema.Struct({
  run: Schema.optional(Schema.Struct({ inputs: Schema.Array(Schema.Number) })),
  generation: Schema.optional(
    Schema.Struct({
      message: Schema.optional(
        Schema.Struct({
          content: Schema.Array(
            Schema.Struct({
              type: Schema.String,
              text: Schema.optional(Schema.String),
              thinking: Schema.optional(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
});

const QueuedTurns = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Schema.Number })),
});

const decodeLiveTurn = Schema.decodeUnknownOption(LiveTurn);
const decodeQueuedTurns = Schema.decodeUnknownOption(QueuedTurns);

const liveTurn = (view: ConversationView, submissionId: SubmissionId) => {
  const live = decodeLiveTurn(view.docs[LiveDoc.definition.kind]);
  return Option.filter(live, ({ run }) => run?.inputs.includes(submissionId) === true);
};

const isUnsettled = (view: ConversationView, submissionId: SubmissionId) => {
  const queued = decodeQueuedTurns(view.docs[InboxDoc.definition.kind]);
  return (
    Option.isSome(liveTurn(view, submissionId)) ||
    Option.exists(queued, ({ items }) => items.some((item) => item.id === submissionId))
  );
};

type ContentBlocks = ReadonlyArray<{
  readonly type: string;
  readonly text?: string | undefined;
  readonly thinking?: string | undefined;
}>;

const joinBlocks = (blocks: ReadonlyArray<string | undefined>) =>
  blocks.filter((text) => text !== undefined && text !== "").join("\n\n");

const textOf = (content: ContentBlocks) => joinBlocks(content.map((block) => block.text));

const thinkingOf = (content: ContentBlocks) => joinBlocks(content.map((block) => block.thinking));

const assistantMessage = (entry: EntryRecord) =>
  entry.model?.find((message) => message.role === "assistant");

const isFailedAttempt = (message: AssistantMessage) =>
  message.stopReason === "error" || message.stopReason === "aborted";

class TurnTracker {
  readonly #submissionId: SubmissionId;
  #lastEntry: EntryId | undefined;
  #sentText = 0;
  #sentThinking = 0;

  constructor(submissionId: SubmissionId) {
    this.#submissionId = submissionId;
  }

  advance(view: ConversationView, submission: SubmissionRecord): ReadonlyArray<TurnEvent> {
    const events: Array<TurnEvent> = [];
    if (this.#lastEntry === undefined) {
      if (submission.entry === undefined) {
        return events;
      }
      this.#lastEntry = submission.entry;
      events.push(TurnEvent.Accepted({ entryId: String(submission.entry) }));
    }

    for (const entry of view.entries) {
      if (entry.id <= this.#lastEntry) {
        continue;
      }
      if (submission.answer !== undefined && entry.id > submission.answer) {
        break;
      }
      this.#lastEntry = entry.id;
      events.push(...this.#entryEvents(entry));
      if (entry.id === submission.answer) {
        const text = textOf(assistantMessage(entry)?.content ?? []);
        return [...events, TurnEvent.Completed({ entryId: String(entry.id), text })];
      }
    }

    return [...events, ...this.#liveEvents(view)];
  }

  #entryEvents(entry: EntryRecord): ReadonlyArray<TurnEvent> {
    if (AssistantEntry.is(entry)) {
      const message = assistantMessage(entry);
      return message === undefined ? [] : this.#assistantEvents(message);
    }
    if (!ToolResultEntry.is(entry)) {
      return [];
    }
    return (entry.model ?? [])
      .filter((message) => message.role === "toolResult")
      .map((message) =>
        TurnEvent.ToolResult({
          callId: message.toolCallId,
          name: message.toolName,
          isError: message.isError,
        }),
      );
  }

  #assistantEvents(message: AssistantMessage): ReadonlyArray<TurnEvent> {
    const deltas = this.#deltas(message.content);
    this.#sentText = 0;
    this.#sentThinking = 0;
    if (isFailedAttempt(message)) {
      const reason = message.errorMessage ?? message.stopReason;
      return [...deltas, TurnEvent.AttemptFailed({ message: reason })];
    }
    const toolCalls = message.content
      .filter((block) => block.type === "toolCall")
      .map((call) =>
        TurnEvent.ToolCall({ callId: call.id, name: call.name, arguments: call.arguments }),
      );
    return [...deltas, ...toolCalls];
  }

  #liveEvents(view: ConversationView): ReadonlyArray<TurnEvent> {
    const live = liveTurn(view, this.#submissionId);
    if (Option.isNone(live)) {
      return [];
    }
    return this.#deltas(live.value.generation?.message?.content ?? []);
  }

  #deltas(content: ContentBlocks): ReadonlyArray<TurnEvent> {
    const events: Array<TurnEvent> = [];
    const thinking = thinkingOf(content);
    if (thinking.length > this.#sentThinking) {
      events.push(TurnEvent.ThinkingDelta({ text: thinking.slice(this.#sentThinking) }));
      this.#sentThinking = thinking.length;
    }
    const text = textOf(content);
    if (text.length > this.#sentText) {
      events.push(TurnEvent.TextDelta({ text: text.slice(this.#sentText) }));
      this.#sentText = text.length;
    }
    return events;
  }
}

const attempt = <A>(operation: string, run: (context: ChordContext) => Promise<A>) =>
  Effect.tryPromise({
    try: (signal) => run(withAbortSignal(signal, BACKGROUND_CONTEXT)),
    catch: (cause) =>
      new PiDurableError({
        operation,
        reason: "harness_failed",
        message: `${operation} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  });

const isId = <I extends Id<string>>(id: number): id is I => Number.isSafeInteger(id) && id > 0;

const parseId = <I extends Id<string>>(raw: string) => {
  const id = Number(raw);
  return isId<I>(id) && String(id) === raw ? id : undefined;
};

const harnessClosed = (operation: string, cause?: unknown) =>
  new PiDurableError({
    operation,
    reason: "harness_closed",
    message: "The harness closed before the turn finished",
    cause,
  });

const watchViews = (conversation: Conversation, operation: string) =>
  Effect.acquireRelease(
    attempt(operation, () => conversation.watch(BACKGROUND_CONTEXT)),
    (watch) => Effect.promise(() => watch.stop()),
  ).pipe(
    Effect.map((watch) => ({
      lastEntryId: watch.value.entries.at(-1)?.id ?? 0,
      views: Stream.callback<ConversationView, PiDurableError>(
        (queue) =>
          Effect.gen(function* () {
            yield* Effect.try({
              try: () =>
                watch.start(async (call) => {
                  if (call.kind === "value") {
                    Queue.offerUnsafe(queue, call.value);
                  }
                }),
              catch: (cause) => harnessClosed(operation, cause),
            });
            yield* Effect.promise(() => watch.closed);
            return yield* harnessClosed(operation);
          }),
        { bufferSize: Number.POSITIVE_INFINITY },
      ),
    })),
  );

const makePiDurable = Effect.fnUntraced(function* (
  openStorage: Effect.Effect<Storage, PiDurableError>,
) {
  const router = yield* BackendRouter;
  const host = yield* HostEnvironment;
  const cliStatus = yield* CliStatusBus;
  const runFork = Effect.runForkWith(yield* Effect.context());

  const registry = createRegistry();
  registry.install(createCodingTools());
  registry.install(yield* cliExtension);

  const onReport = ({ error, ...info }: Report) => {
    runFork(Effect.logError("pi-durable report", info, errorForLog(error)));
  };

  const openHarness = (storage: Storage) =>
    attempt("open", (context) =>
      Harness.open(
        storage,
        {
          models: router.getModels,
          registry,
          env: (target) => host.executionEnv(target.cwd),
          onReport,
          settings: { afterFailedRun: "continue" },
        },
        context,
      ),
    ).pipe(
      Effect.onError(() =>
        attempt("closeStorage", () => storage.close(CLOSE_CONTEXT)).pipe(Effect.ignore),
      ),
    );

  let isShuttingDown = false;
  const harness = yield* Effect.acquireRelease(
    openStorage.pipe(Effect.flatMap(openHarness)),
    (opened) => {
      isShuttingDown = true;
      return attempt("close", () => opened.close(CLOSE_CONTEXT)).pipe(
        Effect.catch((error) => Effect.logError(error)),
      );
    },
  );
  harness.resume();

  const reportClosed = (error: PiDurableError) =>
    isShuttingDown ? harnessClosed(error.operation, error.cause) : error;

  const callHarness = <A>(operation: string, run: (context: ChordContext) => Promise<A>) =>
    attempt(operation, run).pipe(Effect.mapError(reportClosed));

  const findConversation = Effect.fnUntraced(function* (operation: string, sessionId: string) {
    const id = parseId<ConversationId>(sessionId);
    if (id === undefined) {
      return Option.none<Conversation>();
    }
    const conversation = yield* callHarness(operation, (context) =>
      harness.conversation(id, context),
    );
    return Option.fromUndefinedOr(conversation);
  });

  const requireConversation = Effect.fnUntraced(function* (operation: string, sessionId: string) {
    const conversation = yield* findConversation(operation, sessionId);
    if (Option.isNone(conversation)) {
      return yield* new PiDurableError({
        operation,
        reason: "session_not_found",
        message: `Unknown session "${sessionId}"`,
      });
    }
    return conversation.value;
  });

  const requireEntry = Effect.fnUntraced(function* (
    operation: string,
    conversation: Conversation,
    entryId: string,
  ) {
    const id = parseId<EntryId>(entryId);
    if (id !== undefined) {
      const page = yield* callHarness(operation, (context) =>
        conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, context),
      );
      if (page.items.length > 0) {
        return id;
      }
    }
    return yield* new PiDurableError({
      operation,
      reason: "entry_not_found",
      message: `Session "${conversation.id}" has no entry "${entryId}"`,
    });
  });

  const resolveModelRef = Effect.fnUntraced(function* (selection: ModelSelection) {
    const model = yield* router.resolveModel(selection);
    return { provider: model.provider, modelId: model.id };
  });

  const createSession = Effect.fn("PiDurableService.createSession")(function* (
    options: CreateSessionOptions = {},
  ) {
    const { sessionModelOverride, jobModelOverride, channelName, ...agent } = options;
    const model = yield* resolveModelRef({ sessionModelOverride, jobModelOverride, channelName });
    const conversation = yield* callHarness("createSession", (context) =>
      harness.createConversation({ ownership: OWNERLESS, agent: { ...agent, model } }, context),
    );
    return String(conversation.id);
  });

  const forkSession = Effect.fn("PiDurableService.forkSession")(function* (
    parentSessionId: string,
    entryId: string,
    options: ForkSessionOptions = {},
  ) {
    const parent = yield* requireConversation("forkSession", parentSessionId);
    const at = yield* requireEntry("forkSession", parent, entryId);
    const { modelId, ...overrides } = options;
    let agent: AgentChange = overrides;
    if (modelId !== undefined) {
      const model = yield* resolveModelRef({ sessionModelOverride: modelId });
      agent = { ...overrides, model };
    }
    const fork = yield* callHarness("forkSession", (context) =>
      parent.fork(at, { ownership: OWNERLESS, agent }, context),
    );
    return String(fork.id);
  });

  const setModel = Effect.fn("PiDurableService.setModel")(function* (
    sessionId: string,
    modelId: string,
    thinkingLevel?: ModelThinkingLevel,
  ) {
    const conversation = yield* requireConversation("setModel", sessionId);
    const model = yield* resolveModelRef({ sessionModelOverride: modelId });
    const change = thinkingLevel === undefined ? { model } : { model, thinkingLevel };
    yield* callHarness("setModel", (context) => conversation.configure(change, context));
  });

  const abortTurn = Effect.fn("PiDurableService.abortTurn")(function* (sessionId: string) {
    const conversation = yield* requireConversation("abortTurn", sessionId);
    yield* callHarness("abortTurn", (context) => conversation.abort(context));
  });

  const getSession = Effect.fn("PiDurableService.getSession")(function* (sessionId: string) {
    const found = yield* findConversation("getSession", sessionId);
    if (Option.isNone(found)) {
      return Option.none<SessionInfo>();
    }

    const conversation = found.value;
    const info = yield* callHarness("getSession", async (context): Promise<SessionInfo> => {
      const [agent, transcript, live, record] = await Promise.all([
        conversation.agent(context),
        conversation.context(context),
        harness.snapshot(LiveDoc, conversation.id, context),
        harness.commit((tx) => tx.conversation(conversation.id), context),
      ]);
      return {
        sessionId,
        parentSessionId: record?.parent === undefined ? null : String(record.parent.conversationId),
        forkEntryId: record?.parent === undefined ? null : String(record.parent.at),
        modelId: agent.model === undefined ? null : formatModelId(agent.model),
        thinkingLevel: agent.thinkingLevel,
        cwd: agent.cwd ?? host.defaultCwd,
        busy: live?.run !== undefined,
        messages: transcript.entries.flatMap((entry, index) =>
          (transcript.contributions[index] ?? [])
            .filter((message) => message.role !== "system")
            .map((message) => ({ entryId: String(entry.id), message })),
        ),
      };
    });
    return Option.some(info);
  });

  const settledEvents = Effect.fnUntraced(function* (
    conversation: Conversation,
    submission: SubmissionRecord,
  ) {
    const events: Array<TurnEvent> = [];
    if (submission.entry !== undefined) {
      events.push(TurnEvent.Accepted({ entryId: String(submission.entry) }));
    }
    const { answer } = submission;
    if (answer === undefined) {
      return Stream.concat(Stream.fromIterable(events), failUnanswered(submission));
    }

    const page = yield* callHarness("sendMessage", (context) =>
      conversation.entries({ minEntryId: answer, maxEntryId: answer }, 1, undefined, context),
    );
    const text = page.items.map((entry) => textOf(assistantMessage(entry)?.content ?? [])).join("");
    events.push(TurnEvent.Completed({ entryId: String(answer), text }));
    return Stream.fromIterable(events);
  });

  const startTurn = Effect.fn("PiDurableService.startTurn")(function* (
    sessionId: string,
    input: UserInput,
    options: TurnOptions = {},
  ) {
    const conversation = yield* requireConversation("sendMessage", sessionId);
    const { lastEntryId, views } = yield* watchViews(conversation, "sendMessage").pipe(
      Effect.mapError(reportClosed),
    );
    const statuses = yield* PubSub.subscribe(cliStatus);
    const submission = yield* callHarness("sendMessage", (context) =>
      conversation.submit({ ...options, type: "input", content: input }, context),
    );

    const admitted = yield* callHarness("sendMessage", (context) => submission.status(context));
    if (wasSettledBefore(admitted, lastEntryId)) {
      return yield* settledEvents(conversation, admitted);
    }

    const tracker = new TurnTracker(submission.id);
    const cliToolUses = Stream.fromSubscription(statuses).pipe(
      Stream.filter(({ submissionIds }) => submissionIds.includes(String(submission.id))),
      Stream.map(({ invocationId, name, detail }) =>
        TurnEvent.CliToolUse({ invocationId, name, detail }),
      ),
    );

    return views.pipe(
      Stream.mapEffect((view) =>
        callHarness("sendMessage", (context) => submission.status(context)).pipe(
          Effect.map((status) => {
            const events = Stream.fromIterable(tracker.advance(view, status));
            if (isUnsettled(view, submission.id)) {
              return events;
            }
            return Stream.concat(events, failUnanswered(status));
          }),
        ),
      ),
      Stream.flatMap((events) => events),
      Stream.merge(cliToolUses, { haltStrategy: "left" }),
      Stream.takeUntil(TurnEvent.$is("Completed")),
    );
  });

  const resumeTurn = Effect.fn("PiDurableService.resumeTurn")(function* (
    sessionId: string,
    requestId: string,
  ) {
    const conversation = yield* requireConversation("resumeTurn", sessionId);
    const submission = yield* callHarness("resumeTurn", (context) =>
      harness.commit((tx) => tx.submissionByRequest(conversation.id, requestId), context),
    );
    if (submission === undefined) {
      return Option.none<Stream.Stream<TurnEvent, PiDurableError>>();
    }
    return Option.some(yield* startTurn(sessionId, "", { requestId }));
  });

  const sendMessage = (sessionId: string, input: UserInput) =>
    Stream.unwrap(startTurn(sessionId, input)).pipe(
      Stream.withSpan("PiDurableService.sendMessage"),
    );

  return {
    createSession,
    forkSession,
    setModel,
    startTurn,
    resumeTurn,
    sendMessage,
    abortTurn,
    getSession,
  };
});

const wasSettledBefore = (submission: SubmissionRecord, lastEntryId: number) => {
  const isSettled = submission.status === "done" || submission.status === "unanswered";
  return isSettled && (submission.entry ?? 0) <= lastEntryId;
};

const failUnanswered = (submission: SubmissionRecord) => {
  if (submission.status !== "unanswered") {
    return Stream.empty;
  }
  const detail = typeof submission.detail === "string" ? `: ${submission.detail}` : "";
  return Stream.fail(
    new PiDurableError({
      operation: "sendMessage",
      reason: submission.reason === "aborted" ? "turn_aborted" : "turn_failed",
      message: `The turn ended without an answer (${submission.reason})${detail}`,
    }),
  );
};

export class PiDurableService extends Context.Service<
  PiDurableService,
  {
    readonly createSession: (
      options?: CreateSessionOptions,
    ) => Effect.Effect<string, PiDurableError | BackendError>;
    readonly forkSession: (
      parentSessionId: string,
      entryId: string,
      options?: ForkSessionOptions,
    ) => Effect.Effect<string, PiDurableError | BackendError>;
    readonly setModel: (
      sessionId: string,
      modelId: string,
      thinkingLevel?: ModelThinkingLevel,
    ) => Effect.Effect<void, PiDurableError | BackendError>;
    readonly startTurn: (
      sessionId: string,
      input: UserInput,
      options?: TurnOptions,
    ) => Effect.Effect<Stream.Stream<TurnEvent, PiDurableError>, PiDurableError, Scope.Scope>;
    readonly resumeTurn: (
      sessionId: string,
      requestId: string,
    ) => Effect.Effect<
      Option.Option<Stream.Stream<TurnEvent, PiDurableError>>,
      PiDurableError,
      Scope.Scope
    >;
    readonly sendMessage: (
      sessionId: string,
      input: UserInput,
    ) => Stream.Stream<TurnEvent, PiDurableError>;
    readonly abortTurn: (sessionId: string) => Effect.Effect<void, PiDurableError>;
    readonly getSession: (
      sessionId: string,
    ) => Effect.Effect<Option.Option<SessionInfo>, PiDurableError>;
  }
>()("@beansie/server/runtime/PiDurableService") {
  static readonly layerStorage = (openStorage: Effect.Effect<Storage, PiDurableError>) =>
    Layer.effect(PiDurableService, makePiDurable(openStorage));

  static readonly layerFile = (filename: string) =>
    PiDurableService.layerStorage(attempt("openStorage", () => openNodeSqliteStorage(filename)));

  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const { dataDir } = yield* AppConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      yield* fs.makeDirectory(dataDir, { recursive: true });
      return PiDurableService.layerFile(path.join(dataDir, "pi-durable.db"));
    }).pipe(
      Effect.mapError(
        (cause) =>
          new PiDurableError({
            operation: "createDataDir",
            reason: "harness_failed",
            message: `Could not create the data directory: ${cause.message}`,
            cause,
          }),
      ),
    ),
  );
}
