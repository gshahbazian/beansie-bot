import { homedir } from "node:os";
import { join } from "node:path";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
  Array,
  Config,
  Context,
  DateTime,
  Effect,
  FiberSet,
  FileSystem,
  Layer,
  PubSub,
  Schema,
} from "effect";
import type { Api, Model, MutableModels } from "@earendil-works/pi-ai";
import type { ChildProcessSpawner } from "effect/process";

import { AppConfig } from "../config.ts";
import { agyCliProvider } from "./cli-providers/agy.ts";
import { claudeCliProvider } from "./cli-providers/claude.ts";
import { codexCliProvider } from "./cli-providers/codex.ts";
import { isCliModel } from "./cli-providers/shared.ts";
import { CliStatusBus } from "./cli-providers/status.ts";
import { FileCredentialStore } from "./credentials.ts";
import { HostEnvironment } from "./host-env.ts";
import type { CliToolStatus } from "./cli-providers/status.ts";

const AGY_SESSION_LOG = "agy-sessions.log";

export class BackendError extends Schema.TaggedError<BackendError>()("BackendError", {
  reason: Schema.Literals(["invalid_model_id", "unknown_model", "catalog_unavailable"]),
  message: Schema.String,
}) {}

export interface ParsedModelId {
  readonly provider: string;
  readonly modelId: string;
}

export interface ModelSelection {
  readonly sessionModelOverride?: string | null | undefined;
  readonly jobModelOverride?: string | null | undefined;
  readonly channelName?: string | null | undefined;
}

export const formatModelId = ({ provider, modelId }: ParsedModelId) => `${provider}/${modelId}`;

const parseModelId = Effect.fnUntraced(function* (id: string) {
  const separator = id.indexOf("/");
  const provider = id.slice(0, separator);
  const modelId = id.slice(separator + 1);
  if (separator < 1 || modelId === "") {
    return yield* new BackendError({
      reason: "invalid_model_id",
      message: `Invalid model ID "${id}": expected "<provider>/<model>"`,
    });
  }
  return { provider, modelId };
});

export const preferNative = (models: Iterable<Model<Api>>) => {
  const unique = [...new Set(models)];
  return [...unique.filter((model) => !isCliModel(model)), ...unique.filter(isCliModel)];
};

const makeBackendRouter = Effect.fnUntraced(function* (models: MutableModels) {
  const config = yield* AppConfig;

  const channelModel = (channelName: string | null | undefined) => {
    const { channels } = config.models;
    if (!channelName || !Object.hasOwn(channels, channelName)) {
      return undefined;
    }
    return channels[channelName];
  };

  const findModel = Effect.fnUntraced(function* (id: string) {
    const { provider, modelId } = yield* parseModelId(id);
    const model = models.getModel(provider, modelId);
    if (model === undefined) {
      return yield* new BackendError({
        reason: "unknown_model",
        message: `Unknown model "${id}"`,
      });
    }
    return model;
  });

  const resolveModel = Effect.fn("BackendRouter.resolveModel")((selection: ModelSelection = {}) => {
    const id =
      selection.sessionModelOverride ??
      selection.jobModelOverride ??
      channelModel(selection.channelName) ??
      config.models.default;
    return findModel(id);
  });

  const textModels = Effect.fn("BackendRouter.textModels")(function* () {
    const ids = new Set([config.models.default, config.models.dream]);
    const found = yield* Effect.forEach(ids, (id) => Effect.option(findModel(id)));
    return preferNative(Array.getSomes(found));
  });

  const listModels = Effect.fn("BackendRouter.listModels")(() =>
    Effect.tryPromise({
      try: (signal) => models.getAvailable(undefined, { signal }),
      catch: (cause) =>
        new BackendError({
          reason: "catalog_unavailable",
          message: `Could not list models: ${String(cause)}`,
        }),
    }),
  );

  return { parseModelId, resolveModel, textModels, listModels, getModels: () => models };
});

const buildModels = Effect.gen(function* () {
  const { dataDir } = yield* AppConfig;
  const { defaultCwd } = yield* HostEnvironment;
  const statusBus = yield* CliStatusBus;
  const fs = yield* FileSystem.FileSystem;
  const agySessionLog = join(dataDir, AGY_SESSION_LOG);
  const recordAgySession = (sessionId: string) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        fs.writeFileString(
          agySessionLog,
          `${Math.floor(DateTime.toEpochMillis(now) / 1000)} ${sessionId}\n`,
          { flag: "a" },
        ),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Could not record an Antigravity CLI session", { error: error.message }),
      ),
    );
  const onToolUse = (status: CliToolStatus) => {
    PubSub.publishUnsafe(statusBus, status);
  };
  const runFork = yield* FiberSet.makeRuntime<
    ChildProcessSpawner.ChildProcessSpawner,
    void,
    Error
  >();
  const binaries = yield* Config.all({
    claude: cliBinary("CLI_CLAUDE_PATH", "claude"),
    codex: cliBinary("CLI_CODEX_PATH", "codex"),
    agy: cliBinary("CLI_AGY_PATH", "agy"),
  });

  const credentials = new FileCredentialStore(join(dataDir, "credentials.json"));
  const models = builtinModels({ credentials });
  for (const provider of [
    claudeCliProvider({ binary: binaries.claude, defaultCwd, runFork, onToolUse }),
    codexCliProvider({ binary: binaries.codex, defaultCwd, runFork, onToolUse }),
    agyCliProvider({
      binary: binaries.agy,
      defaultCwd,
      runFork,
      onToolUse,
      recordSession: recordAgySession,
    }),
  ]) {
    models.setProvider(provider);
  }
  return models;
});

const cliBinary = (variable: string, command: string) =>
  Config.NonEmptyString(variable).pipe(
    Config.withDefault(join(homedir(), ".local", "bin", command)),
  );

export class BackendRouter extends Context.Service<
  BackendRouter,
  {
    readonly parseModelId: (id: string) => Effect.Effect<ParsedModelId, BackendError>;
    readonly resolveModel: (selection?: ModelSelection) => Effect.Effect<Model<Api>, BackendError>;
    readonly textModels: () => Effect.Effect<ReadonlyArray<Model<Api>>>;
    readonly listModels: () => Effect.Effect<ReadonlyArray<Model<Api>>, BackendError>;
    readonly getModels: () => MutableModels;
  }
>()("@beansie/server/runtime/BackendRouter") {
  static readonly layerModels = (models: MutableModels) =>
    Layer.effect(BackendRouter, makeBackendRouter(models));

  static readonly layer = Layer.effect(
    BackendRouter,
    buildModels.pipe(Effect.flatMap(makeBackendRouter)),
  );
}
