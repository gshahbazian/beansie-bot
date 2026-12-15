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
  UserEntry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import {
  Clock,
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
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import type {
  AgentChange,
  Conversation,
  ConversationId,
  ConversationRecord,
  ConversationView,
  Cursor,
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

import { browseExtension } from "../browse/extension.ts";
import { ChannelWorkspaces } from "../discord/workspaces.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import { discordExtension } from "../discord/extension.ts";
import { AppConfig } from "../config.ts";
import { BeansieMcpService } from "../mcp/service.ts";
import { memoryExtension } from "../memory/extension.ts";
import { t3Extension } from "../t3/extension.ts";
import { schedulerExtension } from "../watchers/scheduler-extension.ts";
import { errorForLog } from "../logging.ts";
import { errorCategory, traced } from "../telemetry.ts";
import { cliExtension } from "./cli-extension.ts";
import { CliStatusBus } from "./cli-providers/status.ts";
import { HostEnvironment } from "./host-env.ts";
import { BackendRouter, formatModelId } from "./models.ts";
import type { BackendError, ModelSelection } from "./models.ts";

const CLOSE_CONTEXT = withoutAbortSignal(BACKGROUND_CONTEXT);
const OWNERLESS = { kind: "ownerless" } as const;
const SCAN_PAGE_SIZE = 100;
const SCREENSHOT_TOOL = "browse_call";
const MAX_TURN_IMAGES = 4;
const MAX_TURN_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
]);

export class PiDurableError extends Schema.TaggedError<PiDurableError>()("PiDurableError", {
  operation: Schema.String,
  reason: Schema.Literals([
    "session_not_found",
    "entry_not_found",
    "turn_aborted",
    "turn_failed",
    "session_busy",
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

type InputSubmission = Extract<SubmissionRecord, { readonly type: "input" }>;

interface ResumedTurn {
  readonly submission: InputSubmission;
  readonly events: Stream.Stream<TurnEvent, PiDurableError>;
}

export interface TurnOptions {
  readonly requestId?: string;
}

export interface PassiveOptions {
  readonly requestId: string;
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

export interface SessionSummary {
  readonly sessionId: string;
  readonly parentSessionId: string | null;
  readonly forkEntryId: string | null;
}

export interface SessionSnapshot {
  readonly sessionId: string;
  readonly modelId: string | null;
  readonly cwd: string;
  readonly busy: boolean;
  readonly messageCount: number;
  readonly lastEntryId: string | null;
}

export interface CommittedEntry {
  readonly entryId: string;
  readonly kind: string;
  readonly messages: ReadonlyArray<Message>;
}

export interface LiveStatus {
  readonly text: string;
  readonly toolNames: ReadonlyArray<string>;
}

export interface SessionDelta {
  readonly entries: ReadonlyArray<CommittedEntry>;
  readonly busy: boolean;
  readonly live: LiveStatus | null;
}

export interface SessionObservation {
  readonly snapshot: SessionSnapshot;
  readonly deltas: Stream.Stream<SessionDelta, PiDurableError>;
}

export interface TurnImage {
  readonly name: string;
  readonly mimeType: string;
  readonly data: Uint8Array;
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
    readonly images?: ReadonlyArray<TurnImage>;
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
              name: Schema.optional(Schema.String),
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

const isBusy = (view: ConversationView) =>
  Option.exists(decodeLiveTurn(view.docs[LiveDoc.definition.kind]), ({ run }) => run !== undefined);

const passiveUserEntry = (content: UserInput, timestamp: number) => ({
  kind: UserEntry.kind,
  model: [{ role: "user" as const, content, timestamp }],
});

const liveStatus = (view: ConversationView): LiveStatus | null => {
  const live = decodeLiveTurn(view.docs[LiveDoc.definition.kind]);
  if (Option.isNone(live) || live.value.run === undefined) {
    return null;
  }
  const content = live.value.generation?.message?.content ?? [];
  return {
    text: textOf(content),
    toolNames: content.flatMap((block) => (block.name === undefined ? [] : [block.name])),
  };
};

const toCommittedEntry = (entry: EntryRecord): CommittedEntry => ({
  entryId: String(entry.id),
  kind: entry.kind,
  messages: (entry.model ?? []).filter((message) => message.role !== "system"),
});

const toSessionSummary = (record: ConversationRecord): SessionSummary => ({
  sessionId: String(record.id),
  parentSessionId: record.parent === undefined ? null : String(record.parent.conversationId),
  forkEntryId: record.parent === undefined ? null : String(record.parent.at),
});

const isAfter = (id: EntryId, after: EntryId | undefined) => after === undefined || id > after;

const isSameLive = (left: LiveStatus | null, right: LiveStatus | null) =>
  left?.text === right?.text && left?.toolNames.join("\n") === right?.toolNames.join("\n");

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

class TurnImages {
  #count = 0;
  #bytes = 0;

  take(message: ToolResultMessage): ReadonlyArray<TurnImage> {
    if (message.toolName !== SCREENSHOT_TOOL) {
      return [];
    }
    const taken: Array<TurnImage> = [];
    for (const block of message.content) {
      const extension = block.type === "image" ? IMAGE_EXTENSIONS.get(block.mimeType) : undefined;
      if (block.type !== "image" || extension === undefined) {
        continue;
      }
      const data = new Uint8Array(Buffer.from(block.data, "base64"));
      const isOverBudget =
        this.#count >= MAX_TURN_IMAGES || this.#bytes + data.byteLength > MAX_TURN_IMAGE_BYTES;
      if (isOverBudget) {
        continue;
      }
      this.#count += 1;
      this.#bytes += data.byteLength;
      taken.push({
        name: `screenshot-${this.#count}.${extension}`,
        mimeType: block.mimeType,
        data,
      });
    }
    return taken;
  }
}

const toolResultEvents = (entry: EntryRecord, images: TurnImages): ReadonlyArray<TurnEvent> =>
  (entry.model ?? []).flatMap((message) => {
    if (message.role !== "toolResult") {
      return [];
    }
    const taken = images.take(message);
    return [
      TurnEvent.ToolResult({
        callId: message.toolCallId,
        name: message.toolName,
        isError: message.isError,
        ...(taken.length > 0 && { images: taken }),
      }),
    ];
  });

class TurnTracker {
  readonly #submissionId: SubmissionId;
  readonly #images = new TurnImages();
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
    return toolResultEvents(entry, this.#images);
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
      initial: watch.value,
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
  const mcp = yield* BeansieMcpService;
  const runFork = Effect.runForkWith(yield* Effect.context());

  const db = yield* GatewayDb;
  const workspaces = yield* ChannelWorkspaces;
  const blocked = new Map<string, PiDurableError>();
  const registry = createRegistry();
  registry.install(createCodingTools());
  registry.install(yield* cliExtension(blocked));
  registry.install(yield* memoryExtension);
  registry.install(yield* t3Extension);
  registry.install(yield* schedulerExtension);
  registry.install(yield* browseExtension);
  registry.install(yield* discordExtension);

  const onReport = (report: Report) => {
    runFork(logReport(report));
  };

  const openHarness = (storage: Storage) =>
    attempt("open", (context) =>
      Harness.open(
        storage,
        {
          models: router.getModels,
          registry,
          env: (target) => {
            const failure = blocked.get(String(target.conversationId));
            if (failure !== undefined) {
              throw failure;
            }
            return host.executionEnv(target.cwd);
          },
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

  const setWorkspace = Effect.fn("PiDurableService.setWorkspace")(function* (
    sessionId: string,
    workspace: { readonly cwd: string; readonly instructions: string },
  ) {
    const conversation = yield* requireConversation("setWorkspace", sessionId);
    yield* callHarness("setWorkspace", (context) => conversation.configure(workspace, context));
  });

  const syncBoundWorkspace = Effect.fnUntraced(
    function* (sessionId: string, ownerId: string) {
      const cwd = yield* workspaces.directory({
        id: ownerId,
        name: `channel-${ownerId}`,
        parent: null,
      });
      const conversation = yield* requireConversation("syncBoundWorkspace", sessionId);
      const agent = yield* callHarness("syncBoundWorkspace", (context) =>
        conversation.agent(context),
      );
      if (agent.cwd !== cwd) {
        yield* setWorkspace(sessionId, { cwd, instructions: yield* workspaces.instructions(cwd) });
      }
    },
    Effect.mapError(
      (cause) =>
        new PiDurableError({
          operation: "syncBoundWorkspace",
          reason: "turn_failed",
          message: cause.message,
          cause,
        }),
    ),
  );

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

  const listSessions = Effect.fn("PiDurableService.listSessions")(function* () {
    const records = yield* callHarness("listSessions", (context) =>
      harness.commit(async (tx) => {
        const found: Array<ConversationRecord> = [];
        let cursor: Cursor | undefined;
        do {
          const page = await tx.scanConversations({}, SCAN_PAGE_SIZE, cursor);
          found.push(...page.items);
          cursor = page.next;
        } while (cursor !== undefined);
        return found;
      }, context),
    );
    return records.filter((record) => record.owner === undefined).map(toSessionSummary);
  });

  const entriesAfter = (
    conversation: Conversation,
    after: EntryId | undefined,
    upTo: EntryId,
    operation = "observeSession",
  ) =>
    callHarness(operation, async (context) => {
      const query = { maxEntryId: upTo, order: "ascending" as const };
      const range = after === undefined ? query : { ...query, minEntryId: after };
      const found: Array<EntryRecord> = [];
      let cursor: Cursor | undefined;
      do {
        const page = await conversation.entries(range, SCAN_PAGE_SIZE, cursor, context);
        found.push(...page.items);
        cursor = page.next;
      } while (cursor !== undefined);
      return found.filter((entry) => isAfter(entry.id, after));
    });

  const missedEntries = (
    conversation: Conversation,
    view: ConversationView,
    after: EntryId | undefined,
  ) => {
    if (view.before === undefined || !isAfter(view.before, after)) {
      return Effect.succeed([]);
    }
    return entriesAfter(conversation, after, view.before);
  };

  const readSnapshot = Effect.fnUntraced(function* (
    conversation: Conversation,
    view: ConversationView,
  ) {
    const lastEntryId = view.entries.at(-1)?.id ?? view.before;
    return yield* callHarness("observeSession", async (context): Promise<SessionSnapshot> => {
      const [agent, transcript] = await Promise.all([
        conversation.agent(context),
        lastEntryId === undefined ? undefined : conversation.context(context, { at: lastEntryId }),
      ]);
      const messageCount = (transcript?.contributions ?? [])
        .flat()
        .filter((message) => message.role !== "system").length;
      return {
        sessionId: String(conversation.id),
        modelId: agent.model === undefined ? null : formatModelId(agent.model),
        cwd: agent.cwd ?? host.defaultCwd,
        busy: isBusy(view),
        messageCount,
        lastEntryId: lastEntryId === undefined ? null : String(lastEntryId),
      };
    });
  });

  const observeSession = Effect.fn("PiDurableService.observeSession")(function* (
    sessionId: string,
  ) {
    const conversation = yield* requireConversation("observeSession", sessionId);
    const { initial, views } = yield* watchViews(conversation, "observeSession").pipe(
      Effect.mapError(reportClosed),
    );
    const snapshot = yield* readSnapshot(conversation, initial);

    let lastEmitted = initial.entries.at(-1)?.id ?? initial.before;
    let lastBusy = snapshot.busy;
    let lastLive = liveStatus(initial);

    const toDelta = Effect.fnUntraced(function* (view: ConversationView) {
      const missed = yield* missedEntries(conversation, view, lastEmitted);
      const after = lastEmitted;
      const fresh = [...missed, ...view.entries].filter((entry) => isAfter(entry.id, after));
      lastEmitted = fresh.at(-1)?.id ?? lastEmitted;
      const busy = isBusy(view);
      const live = liveStatus(view);
      const isUnchanged = fresh.length === 0 && busy === lastBusy && isSameLive(live, lastLive);
      lastBusy = busy;
      lastLive = live;
      if (isUnchanged) {
        return [];
      }
      return [{ entries: fresh.map(toCommittedEntry), busy, live } satisfies SessionDelta];
    });

    const deltas = views.pipe(Stream.mapEffect(toDelta), Stream.flattenIterable);
    return { snapshot, deltas } satisfies SessionObservation;
  });

  const turnEntries = (conversation: Conversation, entry: EntryId | undefined, answer: EntryId) => {
    if (entry !== undefined) {
      return entriesAfter(conversation, entry, answer, "sendMessage");
    }
    return callHarness("sendMessage", (context) =>
      conversation.entries({ minEntryId: answer, maxEntryId: answer }, 1, undefined, context),
    ).pipe(Effect.map((page) => page.items));
  };

  const withCliImages = Effect.fnUntraced(function* (
    events: ReadonlyArray<TurnEvent>,
    submissionId: SubmissionId,
  ) {
    const completedAt = events.findIndex(TurnEvent.$is("Completed"));
    if (completedAt === -1) {
      return events;
    }
    const images = yield* mcp.drainImages([String(submissionId)]);
    if (images.length === 0) {
      return events;
    }
    const callId = `cli-${submissionId}-${SCREENSHOT_TOOL}`;
    const result = TurnEvent.ToolResult({ callId, name: SCREENSHOT_TOOL, isError: false, images });
    return [...events.slice(0, completedAt), result, ...events.slice(completedAt)];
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

    const entries = yield* turnEntries(conversation, submission.entry, answer);
    const images = new TurnImages();
    for (const entry of entries) {
      if (entry.id !== answer && ToolResultEntry.is(entry)) {
        events.push(...toolResultEvents(entry, images));
      }
    }
    const text = entries
      .filter((entry) => entry.id === answer)
      .map((entry) => textOf(assistantMessage(entry)?.content ?? []))
      .join("");
    events.push(TurnEvent.Completed({ entryId: String(answer), text }));
    return Stream.fromIterable(yield* withCliImages(events, submission.id));
  });

  const startTurn = Effect.fnUntraced(
    function* (sessionId: string, input: UserInput, options: TurnOptions = {}) {
      const conversation = yield* requireConversation("sendMessage", sessionId);
      blocked.delete(sessionId);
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
            Effect.flatMap((status) =>
              withCliImages(tracker.advance(view, status), submission.id).pipe(
                Effect.map((advanced) => {
                  const events = Stream.fromIterable(advanced);
                  if (isUnsettled(view, submission.id)) {
                    return events;
                  }
                  return Stream.concat(events, failUnanswered(status));
                }),
              ),
            ),
          ),
        ),
        Stream.flatMap((events) => events),
        Stream.merge(cliToolUses, { haltStrategy: "left" }),
        Stream.takeUntil(TurnEvent.$is("Completed")),
      );
    },
    (effect, sessionId) =>
      traced("PiDurableService.startTurn", { "beansie.session_id": sessionId })(effect),
  );

  const findTurnSubmission = Effect.fn("PiDurableService.findTurnSubmission")(function* (
    sessionId: string,
    requestId: string,
  ) {
    const conversation = yield* findConversation("findTurnSubmission", sessionId);
    if (Option.isNone(conversation)) {
      return Option.none<InputSubmission>();
    }
    const submission = yield* callHarness("findTurnSubmission", (context) =>
      harness.commit((tx) => tx.submissionByRequest(conversation.value.id, requestId), context),
    );
    return Option.fromUndefinedOr(submission).pipe(
      Option.filter((record): record is InputSubmission => record.type === "input"),
    );
  });

  const resumeTurn = Effect.fn("PiDurableService.resumeTurn")(function* (
    sessionId: string,
    requestId: string,
  ) {
    const failure = blocked.get(sessionId);
    if (failure !== undefined) {
      return yield* failure;
    }
    const submission = yield* findTurnSubmission(sessionId, requestId);
    if (Option.isNone(submission)) {
      return Option.none<ResumedTurn>();
    }
    const events = yield* startTurn(sessionId, "", { requestId });
    return Option.some<ResumedTurn>({ submission: submission.value, events });
  });

  const hasActiveWork = async (conversation: Conversation, context: ChordContext) => {
    const [live, inbox] = await Promise.all([
      harness.snapshot(LiveDoc, conversation.id, context),
      harness.snapshot(InboxDoc, conversation.id, context),
    ]);
    return live?.run !== undefined || (inbox?.items.length ?? 0) > 0;
  };

  const isSessionBusy = Effect.fn("PiDurableService.isSessionBusy")(function* (sessionId: string) {
    const conversation = yield* findConversation("isSessionBusy", sessionId);
    if (Option.isNone(conversation)) {
      return false;
    }
    return yield* callHarness("isSessionBusy", (context) =>
      hasActiveWork(conversation.value, context),
    );
  });

  const bindings = yield* db.listChannelSessions();
  const owners = new Map(
    bindings.map((binding) => [
      binding.discordChannelId,
      binding.parentChannelId ?? binding.discordChannelId,
    ]),
  );
  const candidates = new Map(
    bindings.map((binding) => [binding.sessionId, binding.discordChannelId]),
  );
  for (const turn of yield* db.listUnfinishedTurns()) {
    candidates.set(turn.sessionId, turn.discordChannelId);
  }
  for (const [sessionId, channelId] of candidates) {
    if (yield* isSessionBusy(sessionId)) {
      yield* syncBoundWorkspace(sessionId, owners.get(channelId) ?? channelId).pipe(
        Effect.catch((error) => {
          blocked.set(sessionId, error);
          return Effect.logError("Cannot resume channel workspace", errorForLog(error));
        }),
      );
    }
  }
  harness.resume();
  for (const sessionId of blocked.keys()) {
    yield* abortTurn(sessionId);
  }

  const appendPassiveUserMessage = Effect.fn("PiDurableService.appendPassiveUserMessage")(
    function* (sessionId: string, input: UserInput, { requestId }: PassiveOptions) {
      const conversation = yield* requireConversation("appendPassiveUserMessage", sessionId);
      const timestamp = yield* Clock.currentTimeMillis;
      const entry = passiveUserEntry(input, timestamp);
      const admitted = yield* callHarness("appendPassiveUserMessage", (context) =>
        conversation.commit(async (tx) => {
          const existing = await tx.submissionByRequest(conversation.id, requestId);
          if (existing?.type === "write" && existing.entry !== undefined) {
            return { entry: existing.entry };
          }
          const [live, inbox] = await Promise.all([
            tx.doc(LiveDoc, conversation.id),
            tx.doc(InboxDoc, conversation.id),
          ]);
          if (live.run !== undefined || inbox.items.length > 0) {
            return undefined;
          }
          const id = await conversation.admit(tx, { type: "write", requestId, entry });
          return { id };
        }, context),
      );
      if (admitted === undefined) {
        return yield* new PiDurableError({
          operation: "appendPassiveUserMessage",
          reason: "session_busy",
          message: "The session is busy",
        });
      }
      if ("entry" in admitted) {
        return String(admitted.entry);
      }
      const submission = yield* callHarness("appendPassiveUserMessage", (context) =>
        harness.commit((tx) => tx.submission(admitted.id), context),
      );
      if (submission?.status !== "done" || submission.entry === undefined) {
        return yield* new PiDurableError({
          operation: "appendPassiveUserMessage",
          reason: "turn_failed",
          message: `The passive write was not placed (${submission?.status ?? "missing"})`,
        });
      }
      return String(submission.entry);
    },
  );

  const getEntryText = Effect.fn("PiDurableService.getEntryText")(function* (
    sessionId: string,
    entryId: string,
  ) {
    const conversation = yield* findConversation("getEntryText", sessionId);
    const id = parseId<EntryId>(entryId);
    if (Option.isNone(conversation) || id === undefined) {
      return Option.none<string>();
    }
    const page = yield* callHarness("getEntryText", (context) =>
      conversation.value.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, context),
    );
    const entry = page.items[0];
    if (entry === undefined) {
      return Option.none<string>();
    }
    const text = toCommittedEntry(entry)
      .messages.map((message) =>
        typeof message.content === "string"
          ? message.content
          : message.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n"),
      )
      .filter((part) => part !== "")
      .join("\n");
    return text === "" ? Option.none<string>() : Option.some(text);
  });

  const getBranchEntries = Effect.fn("PiDurableService.getBranchEntries")(function* (
    sessionId: string,
    afterEntryId: string,
  ) {
    const conversation = yield* requireConversation("getBranchEntries", sessionId);
    const after = parseId<EntryId>(afterEntryId);
    if (after === undefined) {
      return yield* new PiDurableError({
        operation: "getBranchEntries",
        reason: "entry_not_found",
        message: `Invalid entry "${afterEntryId}"`,
      });
    }
    const entries = yield* callHarness("getBranchEntries", async (context) => {
      const found: Array<EntryRecord> = [];
      let cursor: Cursor | undefined;
      do {
        const page = await conversation.entries(
          { minEntryId: after, order: "ascending" },
          SCAN_PAGE_SIZE,
          cursor,
          context,
        );
        found.push(...page.items);
        cursor = page.next;
      } while (cursor !== undefined);
      return found;
    });
    return entries
      .filter((entry) => entry.id > after && (UserEntry.is(entry) || AssistantEntry.is(entry)))
      .map(toCommittedEntry);
  });

  const findPassiveSubmission = Effect.fn("PiDurableService.findPassiveSubmission")(function* (
    sessionId: string,
    requestId: string,
  ) {
    const conversation = yield* findConversation("findPassiveSubmission", sessionId);
    if (Option.isNone(conversation)) {
      return Option.none<string>();
    }
    const { id } = conversation.value;
    const submission = yield* callHarness("findPassiveSubmission", (context) =>
      harness.commit((tx) => tx.submissionByRequest(id, requestId), context),
    );
    if (submission?.type !== "write" || submission.entry === undefined) {
      return Option.none<string>();
    }
    return Option.some(String(submission.entry));
  });

  const sendMessage = (sessionId: string, input: UserInput) =>
    Stream.unwrap(startTurn(sessionId, input)).pipe(
      Stream.withSpan("PiDurableService.sendMessage"),
    );

  return {
    createSession,
    forkSession,
    syncBoundWorkspace,
    setWorkspace,
    setModel,
    startTurn,
    findTurnSubmission,
    resumeTurn,
    appendPassiveUserMessage,
    findPassiveSubmission,
    getEntryText,
    getBranchEntries,
    isSessionBusy,
    sendMessage,
    abortTurn,
    getSession,
    listSessions,
    observeSession,
  };
});

export const logReport = ({ error, ...info }: Report) =>
  Effect.logError(
    "pi-durable report",
    { ...info, errorType: errorCategory(error).name },
    errorForLog(error),
  );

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
    readonly syncBoundWorkspace: (
      sessionId: string,
      ownerId: string,
    ) => Effect.Effect<void, PiDurableError>;
    readonly setWorkspace: (
      sessionId: string,
      workspace: { readonly cwd: string; readonly instructions: string },
    ) => Effect.Effect<void, PiDurableError>;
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
    readonly findTurnSubmission: (
      sessionId: string,
      requestId: string,
    ) => Effect.Effect<Option.Option<InputSubmission>, PiDurableError>;
    readonly resumeTurn: (
      sessionId: string,
      requestId: string,
    ) => Effect.Effect<Option.Option<ResumedTurn>, PiDurableError, Scope.Scope>;
    readonly appendPassiveUserMessage: (
      sessionId: string,
      input: UserInput,
      options: PassiveOptions,
    ) => Effect.Effect<string, PiDurableError>;
    readonly findPassiveSubmission: (
      sessionId: string,
      requestId: string,
    ) => Effect.Effect<Option.Option<string>, PiDurableError>;
    readonly getEntryText: (
      sessionId: string,
      entryId: string,
    ) => Effect.Effect<Option.Option<string>, PiDurableError>;
    readonly getBranchEntries: (
      sessionId: string,
      afterEntryId: string,
    ) => Effect.Effect<ReadonlyArray<CommittedEntry>, PiDurableError>;
    readonly isSessionBusy: (sessionId: string) => Effect.Effect<boolean, PiDurableError>;
    readonly sendMessage: (
      sessionId: string,
      input: UserInput,
    ) => Stream.Stream<TurnEvent, PiDurableError>;
    readonly abortTurn: (sessionId: string) => Effect.Effect<void, PiDurableError>;
    readonly getSession: (
      sessionId: string,
    ) => Effect.Effect<Option.Option<SessionInfo>, PiDurableError>;
    readonly listSessions: () => Effect.Effect<ReadonlyArray<SessionSummary>, PiDurableError>;
    readonly observeSession: (
      sessionId: string,
    ) => Effect.Effect<SessionObservation, PiDurableError, Scope.Scope>;
  }
>()("@beansie/server/runtime/PiDurableService") {
  static readonly layerStorage = (openStorage: Effect.Effect<Storage, PiDurableError>) =>
    Layer.effect(PiDurableService, makePiDurable(openStorage)).pipe(
      Layer.provide(ChannelWorkspaces.layer),
    );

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
