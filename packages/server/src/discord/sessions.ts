import { ChannelType } from "discord.js";
import { Context, Effect, Layer, Option, Semaphore } from "effect";

import { AppConfig } from "../config.ts";
import { errorForLog } from "../logging.ts";
import { BackendRouter, formatModelId } from "../runtime/models.ts";
import { PiDurableService } from "../runtime/pi-durable.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import { DiscordTransport, RequestRejected } from "./transport.ts";
import { ChannelWorkspaces } from "./workspaces.ts";
import type { BackendError } from "../runtime/models.ts";
import type { PiDurableError } from "../runtime/pi-durable.ts";
import type { ChannelSession, DbError } from "../storage/gateway-db.ts";
import type { MessageRecord } from "../storage/message-record.ts";
import type { DiscordChannel } from "./transport.ts";
import type { FreshTarget } from "./workspaces.ts";

export const STILL_WORKING = "Still working on that message. Send this again once it finishes.";

export type SessionError = BackendError | DbError | PiDurableError | RequestRejected;

export interface EffectiveModel {
  readonly modelId: string;
  readonly source: "session override" | "channel default" | "global default";
}

export interface ResolvedSession {
  readonly binding: ChannelSession;
  readonly modelId: string;
  readonly isNewFork: boolean;
}

export interface PreparedSession {
  readonly sessionId: string;
  readonly modelOverride: string | null;
}

export interface PreparedFork extends PreparedSession {
  readonly source: MessageRecord;
}

const makeChannelSessions = Effect.gen(function* () {
  const config = yield* AppConfig;
  const db = yield* GatewayDb;
  const pi = yield* PiDurableService;
  const backends = yield* BackendRouter;
  const workspaces = yield* ChannelWorkspaces;
  const transport = yield* DiscordTransport;
  const resolveTarget = Effect.fnUntraced(function* (target: FreshTarget) {
    if (target.parent?.name !== null || Option.isSome(yield* db.getWorkspace(target.parent.id))) {
      return target;
    }
    const parent = yield* transport
      .fetchChannel(target.parent.id)
      .pipe(Effect.mapError((error) => new RequestRejected({ message: error.message })));
    return { ...target, parent };
  });
  const directory = (target: FreshTarget) =>
    resolveTarget(target).pipe(Effect.flatMap(workspaces.directory));
  const prepare = (target: FreshTarget) =>
    resolveTarget(target).pipe(Effect.flatMap(workspaces.prepare));
  const locks = new Map<string, Semaphore.Semaphore>();

  const withLock = <A, E, R>(channelId: string, effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      const lock = locks.get(channelId) ?? Semaphore.makeUnsafe(1);
      locks.set(channelId, lock);
      return lock.withPermit(effect);
    });

  const flushPassiveNotes = Effect.fnUntraced(function* (channelId: string) {
    const binding = yield* db.getChannelSession(channelId);
    if (Option.isNone(binding)) {
      return;
    }
    const pending = yield* db.listPendingPassiveNotes(channelId);
    for (const { requestId, content } of pending) {
      const written = yield* pi
        .appendPassiveUserMessage(binding.value.sessionId, content, { requestId })
        .pipe(
          Effect.as(true),
          Effect.catchIf(
            ({ reason }) => reason === "session_busy",
            () => Effect.succeed(false),
          ),
        );
      if (!written) {
        return;
      }
      yield* db.settlePassiveNote(channelId, requestId);
    }
  });

  const reconcileClaim = Effect.fnUntraced(
    function* (
      channelId: string,
      sessionId: string,
      messageId: string,
      whenMissing: "release" | "keep" = "release",
    ) {
      const submission = Option.getOrUndefined(yield* pi.findTurnSubmission(sessionId, messageId));
      if (submission?.entry !== undefined) {
        yield* db.settleClaimedPassiveNotes(channelId, messageId);
        return;
      }
      if (submission === undefined && whenMissing === "keep") {
        return;
      }
      if (submission === undefined || submission.status === "unanswered") {
        yield* db.releaseClaimedPassiveNotes(channelId, messageId);
      }
    },
    Effect.catch((error) =>
      Effect.logWarning("Could not reconcile claimed conversation notes", errorForLog(error)),
    ),
  );

  const modelKey = ({ id, name, parent }: FreshTarget) =>
    [id, name, parent?.id, parent?.name].find(
      (key) => typeof key === "string" && Object.hasOwn(config.models.channels, key),
    );

  const effectiveModel = Effect.fnUntraced(function* (
    channel: FreshTarget,
    modelOverride: string | null,
  ) {
    const channelName = modelKey(channel);
    const model = yield* backends.resolveModel({
      sessionModelOverride: modelOverride,
      channelName,
    });
    const modelId = formatModelId({ provider: model.provider, modelId: model.id });
    if (modelOverride !== null) {
      return { modelId, source: "session override" } as const;
    }
    if (channelName !== undefined) {
      return { modelId, source: "channel default" } as const;
    }
    return { modelId, source: "global default" } as const;
  });

  const prepareFresh = Effect.fnUntraced(function* (
    target: FreshTarget,
    modelOverride: string | null,
  ) {
    const sessionId = yield* pi.createSession({
      ...(yield* prepare(target)),
      sessionModelOverride: modelOverride,
      channelName: modelKey(target),
    });
    return { sessionId, modelOverride };
  });

  const bindFresh = (
    channel: DiscordChannel,
    session: PreparedSession,
    kind?: ChannelSession["kind"],
  ) =>
    db.upsertChannelSession({
      ...session,
      discordChannelId: channel.id,
      parentChannelId: channel.parent?.id ?? null,
      parentSessionId: null,
      forkEntryId: null,
      sourceChannelId: null,
      kind: kind ?? (channel.type === ChannelType.GuildText ? "channel" : "fresh"),
    });

  const prepareFork = Effect.fnUntraced(function* (channel: DiscordChannel, source: MessageRecord) {
    const sessionId = yield* pi.forkSession(
      source.sessionId,
      source.entryId,
      yield* prepare(channel),
    );
    const info = yield* pi.getSession(sessionId);
    return {
      source,
      sessionId,
      modelOverride: Option.match(info, { onNone: () => null, onSome: ({ modelId }) => modelId }),
    };
  });

  const bindFork = (channel: DiscordChannel, { source, ...session }: PreparedFork) =>
    db.upsertChannelSession({
      ...session,
      discordChannelId: channel.id,
      parentChannelId: channel.parent?.id ?? null,
      parentSessionId: source.sessionId,
      forkEntryId: source.entryId,
      sourceChannelId: source.discordChannelId,
      kind: "fork",
    });

  const findForkSource = Effect.fnUntraced(function* (channel: DiscordChannel) {
    const { parent } = channel;
    if (channel.type !== ChannelType.PublicThread || parent === null || !parent.isText) {
      return Option.none<MessageRecord>();
    }
    const starter = yield* db.getMessageByDiscordId(channel.id);
    if (Option.isNone(starter) && Option.isSome(yield* db.getUnfinishedTurn(channel.id))) {
      return yield* new RequestRejected({ message: STILL_WORKING });
    }
    return Option.filter(starter, ({ discordChannelId }) => discordChannelId === parent.id);
  });

  const bindUnbound = Effect.fnUntraced(function* (channel: DiscordChannel) {
    const source = yield* findForkSource(channel);
    if (Option.isSome(source)) {
      const binding = yield* bindFork(channel, yield* prepareFork(channel, source.value));
      return { binding, isNewFork: true };
    }
    const binding = yield* bindFresh(channel, yield* prepareFresh(channel, null));
    return { binding, isNewFork: false };
  });

  const syncWorkspace = Effect.fnUntraced(function* (channel: DiscordChannel, sessionId: string) {
    const cwd = yield* directory(channel);
    const info = yield* pi.getSession(sessionId);
    if (Option.exists(info, (session) => session.cwd !== cwd)) {
      yield* pi.setWorkspace(sessionId, { cwd, instructions: yield* workspaces.instructions(cwd) });
    }
    return Option.map(info, ({ modelId }) => modelId);
  });

  const syncSession = Effect.fnUntraced(function* (
    channel: DiscordChannel,
    binding: ChannelSession,
    modelId: string,
  ) {
    const current = yield* syncWorkspace(channel, binding.sessionId);
    if (Option.exists(current, (id) => id !== modelId)) {
      yield* pi.setModel(binding.sessionId, modelId);
    }
  });

  const resolve = Effect.fn("ChannelSessions.resolve")(function* (channel: DiscordChannel) {
    const existing = yield* db.getChannelSession(channel.id);
    const { binding, isNewFork } = Option.isSome(existing)
      ? { binding: existing.value, isNewFork: false }
      : yield* bindUnbound(channel);
    const { modelId } = yield* effectiveModel(channel, binding.modelOverride);
    yield* syncSession(channel, binding, modelId);
    return { binding, modelId, isNewFork };
  });

  const setModelOverride = Effect.fn("ChannelSessions.setModelOverride")(function* (
    channel: DiscordChannel,
    modelOverride: string | null,
  ) {
    const model = yield* effectiveModel(channel, modelOverride);
    const existing = yield* db.getChannelSession(channel.id);
    if (Option.isNone(existing) && modelOverride === null) {
      return model;
    }
    const binding = Option.isSome(existing)
      ? existing.value
      : (yield* bindUnbound(channel)).binding;
    yield* syncSession(channel, binding, model.modelId);
    yield* db.setModelOverride(channel.id, modelOverride);
    return model;
  });

  return {
    directory,
    syncWorkspace,
    withLock,
    flushPassiveNotes,
    reconcileClaim,
    effectiveModel,
    resolve,
    setModelOverride,
    prepareFresh,
    bindFresh,
    prepareFork,
    bindFork,
  };
});

export class ChannelSessions extends Context.Service<
  ChannelSessions,
  {
    readonly directory: (
      channel: DiscordChannel,
    ) => Effect.Effect<string, DbError | RequestRejected>;
    readonly syncWorkspace: (
      channel: DiscordChannel,
      sessionId: string,
    ) => Effect.Effect<Option.Option<string | null>, SessionError>;
    readonly withLock: <A, E, R>(
      channelId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly flushPassiveNotes: (
      channelId: string,
    ) => Effect.Effect<void, DbError | PiDurableError>;
    readonly reconcileClaim: (
      channelId: string,
      sessionId: string,
      messageId: string,
      whenMissing?: "release" | "keep",
    ) => Effect.Effect<void>;
    readonly effectiveModel: (
      channel: FreshTarget,
      modelOverride: string | null,
    ) => Effect.Effect<EffectiveModel, BackendError>;
    readonly resolve: (channel: DiscordChannel) => Effect.Effect<ResolvedSession, SessionError>;
    readonly setModelOverride: (
      channel: DiscordChannel,
      modelOverride: string | null,
    ) => Effect.Effect<EffectiveModel, SessionError>;
    readonly prepareFresh: (
      target: FreshTarget,
      modelOverride: string | null,
    ) => Effect.Effect<PreparedSession, SessionError>;
    readonly bindFresh: (
      channel: DiscordChannel,
      session: PreparedSession,
      kind?: ChannelSession["kind"],
    ) => Effect.Effect<ChannelSession, DbError>;
    readonly prepareFork: (
      channel: DiscordChannel,
      source: MessageRecord,
    ) => Effect.Effect<PreparedFork, SessionError>;
    readonly bindFork: (
      channel: DiscordChannel,
      fork: PreparedFork,
    ) => Effect.Effect<ChannelSession, DbError>;
  }
>()("@beansie/server/discord/ChannelSessions") {
  static readonly layer = Layer.effect(ChannelSessions, makeChannelSessions).pipe(
    Layer.provide(ChannelWorkspaces.layer),
  );
}
