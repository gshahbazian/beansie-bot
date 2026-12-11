import { ChannelType } from "discord.js";
import { Context, Effect, Layer, Option, Semaphore } from "effect";

import { AppConfig } from "../config.ts";
import { errorForLog } from "../logging.ts";
import { BackendRouter, formatModelId } from "../runtime/models.ts";
import { PiDurableService } from "../runtime/pi-durable.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import { RequestRejected } from "./transport.ts";
import type { BackendError } from "../runtime/models.ts";
import type { PiDurableError } from "../runtime/pi-durable.ts";
import type { ChannelSession, DbError } from "../storage/gateway-db.ts";
import type { MessageRecord } from "../storage/message-record.ts";
import type { DiscordChannel } from "./transport.ts";

export const STILL_WORKING = "Still working on that message. Send this again once it finishes.";

export type SessionError = BackendError | DbError | PiDurableError;

export interface EffectiveModel {
  readonly modelId: string;
  readonly source: "session override" | "channel default" | "global default";
}

export interface ResolvedSession {
  readonly binding: ChannelSession;
  readonly modelId: string;
  readonly isNewFork: boolean;
}

export interface FreshTarget {
  readonly id?: string;
  readonly name: string;
  readonly parent: Pick<NonNullable<DiscordChannel["parent"]>, "id" | "name"> | null;
}

export interface PreparedSession {
  readonly sessionId: string;
  readonly modelOverride: string | null;
  readonly defaultProjectPath: string | null;
}

export interface PreparedFork extends PreparedSession {
  readonly source: MessageRecord;
}

const makeChannelSessions = Effect.gen(function* () {
  const config = yield* AppConfig;
  const db = yield* GatewayDb;
  const pi = yield* PiDurableService;
  const backends = yield* BackendRouter;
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

  const projectPathOf = Effect.fnUntraced(function* (channelId: string) {
    const binding = yield* db.getChannelSession(channelId);
    return Option.isSome(binding) ? binding.value.defaultProjectPath : null;
  });

  const inheritProjectPath = Effect.fnUntraced(function* ({ id, parent }: FreshTarget) {
    if (id !== undefined && Option.isSome(yield* db.getChannelSession(id))) {
      return yield* projectPathOf(id);
    }
    if (parent === null) {
      return null;
    }
    return yield* projectPathOf(parent.id);
  });

  const prepareFresh = Effect.fnUntraced(function* (
    target: FreshTarget,
    modelOverride: string | null,
  ) {
    const defaultProjectPath = yield* inheritProjectPath(target);
    const selection = { sessionModelOverride: modelOverride, channelName: modelKey(target) };
    const sessionId = yield* pi.createSession(
      defaultProjectPath === null ? selection : { ...selection, cwd: defaultProjectPath },
    );
    return { sessionId, modelOverride, defaultProjectPath };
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

  const prepareFork = Effect.fnUntraced(function* (source: MessageRecord) {
    const sessionId = yield* pi.forkSession(source.sessionId, source.entryId);
    const info = yield* pi.getSession(sessionId);
    return {
      source,
      sessionId,
      modelOverride: Option.match(info, { onNone: () => null, onSome: ({ modelId }) => modelId }),
      defaultProjectPath: yield* projectPathOf(source.discordChannelId),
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
      const binding = yield* bindFork(channel, yield* prepareFork(source.value));
      return { binding, isNewFork: true };
    }
    const binding = yield* bindFresh(channel, yield* prepareFresh(channel, null));
    return { binding, isNewFork: false };
  });

  const syncModel = Effect.fnUntraced(function* (binding: ChannelSession, modelId: string) {
    const info = yield* pi.getSession(binding.sessionId);
    if (Option.exists(info, (session) => session.modelId !== modelId)) {
      yield* pi.setModel(binding.sessionId, modelId);
    }
  });

  const resolve = Effect.fn("ChannelSessions.resolve")(function* (channel: DiscordChannel) {
    const existing = yield* db.getChannelSession(channel.id);
    const { binding, isNewFork } = Option.isSome(existing)
      ? { binding: existing.value, isNewFork: false }
      : yield* bindUnbound(channel);
    const { modelId } = yield* effectiveModel(channel, binding.modelOverride);
    yield* syncModel(binding, modelId);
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
    yield* db.setModelOverride(channel.id, modelOverride);
    yield* syncModel(binding, model.modelId);
    return model;
  });

  return {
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
    readonly resolve: (
      channel: DiscordChannel,
    ) => Effect.Effect<ResolvedSession, SessionError | RequestRejected>;
    readonly setModelOverride: (
      channel: DiscordChannel,
      modelOverride: string | null,
    ) => Effect.Effect<EffectiveModel, SessionError | RequestRejected>;
    readonly prepareFresh: (
      target: FreshTarget,
      modelOverride: string | null,
    ) => Effect.Effect<PreparedSession, SessionError>;
    readonly bindFresh: (
      channel: DiscordChannel,
      session: PreparedSession,
      kind?: ChannelSession["kind"],
    ) => Effect.Effect<ChannelSession, DbError>;
    readonly prepareFork: (source: MessageRecord) => Effect.Effect<PreparedFork, SessionError>;
    readonly bindFork: (
      channel: DiscordChannel,
      fork: PreparedFork,
    ) => Effect.Effect<ChannelSession, DbError>;
  }
>()("@beansie/server/discord/ChannelSessions") {
  static readonly layer = Layer.effect(ChannelSessions, makeChannelSessions);
}
