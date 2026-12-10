import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  Config,
  Context,
  Cron,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Result,
  Schema,
} from "effect";
import { parse as parseYaml, YAMLParseError } from "yaml";

import { DiscordId } from "./discord-id.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DEFAULT_CONFIG_FILE = "~/.config/beansie-bot/config.yaml";
const DEFAULT_DATA_DIR = "~/.local/share/beansie-bot";
const DEFAULT_MODEL = "google/gemini-4-neon";
const DEFAULT_DREAM_MODEL = "anthropic/claude-opus-5-5";
export const DEFAULT_DREAM_SCHEDULE = "0 3 * * *";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export const parseDreamSchedule = (
  expression: string,
  now?: DateTime.DateTime,
): Result.Result<Cron.Cron, string> => {
  const parsed = Cron.parse(expression, DateTime.zoneMakeLocal());
  if (Result.isFailure(parsed)) {
    return Result.fail(parsed.failure.message);
  }
  try {
    Cron.next(parsed.success, now);
  } catch (error) {
    return Result.fail(error instanceof Error ? error.message : String(error));
  }
  return Result.succeed(parsed.success);
};

const ModelId = Schema.String.check(
  Schema.isPattern(/^[^\s/]+\/\S+$/u, {
    expected: 'a model ID like "google/gemini-4-neon" or "cli-claude/opus"',
  }),
);

const BotToken = Schema.RedactedFromValue(Schema.NonEmptyString, { label: "discord.botToken" });

const emptySection = Effect.succeed({});

const DiscordConfig = Schema.Struct({
  botToken: Schema.optional(BotToken),
  guildId: Schema.optional(DiscordId),
  alertsChannelId: Schema.optional(DiscordId),
  dreamLogChannelId: Schema.optional(DiscordId),
  allowedUserIds: Schema.NullOr(Schema.Array(DiscordId)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});

const ModelsConfig = Schema.Struct({
  default: ModelId.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_MODEL))),
  dream: ModelId.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_DREAM_MODEL))),
  channels: Schema.NullOr(Schema.Record(Schema.String, ModelId)).pipe(
    Schema.withDecodingDefault(emptySection),
  ),
});

const DreamConfig = Schema.Struct({
  schedule: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DREAM_SCHEDULE)),
  ),
});

const isHttpUrl = (value: string) => {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
};

const McpUrl = Schema.NonEmptyString.check(
  Schema.makeFilter((value: string) => isHttpUrl(value) || "Expected an http:// or https:// URL"),
);

const T3Token = Schema.RedactedFromValue(Schema.NonEmptyString, { label: "t3.mcpToken" });

const T3Config = Schema.Struct({
  mcpUrl: Schema.optional(McpUrl),
  mcpToken: Schema.optional(T3Token),
});

const HeartbeatUrl = Schema.RedactedFromValue(Schema.NonEmptyString, { label: "heartbeatUrl" });

const DEFAULT_BROWSE_ARGS = ["mcp"];
const DEFAULT_BROWSE_TIMEOUT_SECONDS = 60;

const BrowseTimeoutSeconds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300 }));

const BrowseConfig = Schema.Struct({
  command: Schema.optional(Schema.NonEmptyString),
  args: Schema.NullOr(Schema.Array(Schema.NonEmptyString)).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSE_ARGS)),
  ),
  timeoutSeconds: BrowseTimeoutSeconds.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSE_TIMEOUT_SECONDS)),
  ),
});

const ConfigFile = Schema.Struct({
  host: Schema.NonEmptyString.pipe(Schema.withDecodingDefault(Effect.succeed("127.0.0.1"))),
  port: Schema.Port.pipe(Schema.withDecodingDefault(Effect.succeed(4242))),
  dataDir: Schema.NonEmptyString.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_DATA_DIR))),
  discord: Schema.NullOr(DiscordConfig).pipe(Schema.withDecodingDefault(emptySection)),
  models: Schema.NullOr(ModelsConfig).pipe(Schema.withDecodingDefault(emptySection)),
  dream: Schema.NullOr(DreamConfig).pipe(Schema.withDecodingDefault(emptySection)),
  t3: Schema.NullOr(T3Config).pipe(Schema.withDecodingDefault(emptySection)),
  browse: Schema.NullOr(BrowseConfig).pipe(Schema.withDecodingDefault(emptySection)),
  heartbeatUrl: Schema.optional(HeartbeatUrl),
});

interface NormalizedConfigFile {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly discord: {
    readonly botToken: (typeof BotToken)["Type"] | undefined;
    readonly guildId: string | undefined;
    readonly alertsChannelId: string | undefined;
    readonly dreamLogChannelId: string | undefined;
    readonly allowedUserIds: ReadonlyArray<string>;
  };
  readonly models: {
    readonly default: string;
    readonly dream: string;
    readonly channels: Readonly<Record<string, string>>;
  };
  readonly dream: {
    readonly schedule: string | null;
  };
  readonly t3: {
    readonly mcpUrl: string | undefined;
    readonly mcpToken: (typeof T3Token)["Type"] | undefined;
  };
  readonly browse: {
    readonly command: string | undefined;
    readonly args: ReadonlyArray<string>;
    readonly timeoutSeconds: number;
  };
  readonly heartbeatUrl: (typeof HeartbeatUrl)["Type"] | undefined;
}

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  message: Schema.String,
}) {}

const toEnvError = Effect.mapError(
  (error: Config.ConfigError) =>
    new ConfigError({ message: `Invalid environment variable:\n${error.cause.message}` }),
);

const decodeConfigFile = Schema.decodeUnknownSync(ConfigFile, {
  errors: "all",
  onExcessProperty: "error",
});

const expandHome = (target: string, path: Path.Path) => {
  if (target === "~") {
    return homedir();
  }
  if (target.startsWith("~/")) {
    return path.join(homedir(), target.slice(2));
  }
  return target;
};

const resolvePath = (baseDir: string, target: string, path: Path.Path) =>
  path.resolve(baseDir, expandHome(target, path));

const formatFileError = (cause: unknown) => {
  if (cause instanceof YAMLParseError) {
    return cause.message.split("\n", 1).join("");
  }
  if (cause instanceof Error) {
    return cause.message;
  }
  return String(cause);
};

const normalizeConfigFile = (raw: typeof ConfigFile.Type): NormalizedConfigFile => ({
  host: raw.host,
  port: raw.port,
  dataDir: raw.dataDir,
  discord: {
    botToken: raw.discord?.botToken,
    guildId: raw.discord?.guildId,
    alertsChannelId: raw.discord?.alertsChannelId,
    dreamLogChannelId: raw.discord?.dreamLogChannelId,
    allowedUserIds: raw.discord?.allowedUserIds ?? [],
  },
  models: {
    default: raw.models?.default ?? DEFAULT_MODEL,
    dream: raw.models?.dream ?? DEFAULT_DREAM_MODEL,
    channels: raw.models?.channels ?? {},
  },
  dream: {
    schedule: raw.dream === null ? DEFAULT_DREAM_SCHEDULE : raw.dream.schedule,
  },
  t3: {
    mcpUrl: raw.t3?.mcpUrl,
    mcpToken: raw.t3?.mcpToken,
  },
  browse: {
    command: raw.browse?.command,
    args: raw.browse?.args ?? DEFAULT_BROWSE_ARGS,
    timeoutSeconds: raw.browse?.timeoutSeconds ?? DEFAULT_BROWSE_TIMEOUT_SECONDS,
  },
  heartbeatUrl: raw.heartbeatUrl,
});

const parseConfigFile = (file: string, source: string) =>
  Effect.try({
    try: () =>
      normalizeConfigFile(decodeConfigFile(parseYaml(source, { logLevel: "error" }) ?? {})),
    catch: (cause) =>
      new ConfigError({ message: `Invalid config in ${file}:\n${formatFileError(cause)}` }),
  });

const readConfigFile = Effect.fnUntraced(function* (baseDir: string, defaultConfigFile: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const explicitPath = yield* Config.option(Config.String("CONFIG_PATH")).pipe(toEnvError);
  const file = resolvePath(
    baseDir,
    Option.getOrElse(explicitPath, () => defaultConfigFile),
    path,
  );

  const source = yield* fs.readFileString(file).pipe(
    Effect.catchReason("PlatformError", "NotFound", (_reason, error) =>
      Option.isNone(explicitPath) ? Effect.succeed("") : Effect.fail(error),
    ),
    Effect.mapError(
      (error) => new ConfigError({ message: `Could not read ${file}: ${error.message}` }),
    ),
  );

  return yield* parseConfigFile(file, source);
});

const envOverlay = (file: NormalizedConfigFile) =>
  Config.all({
    host: Config.NonEmptyString("HOST").pipe(Config.withDefault(file.host)),
    port: Config.Port("PORT").pipe(Config.withDefault(file.port)),
    dataDir: Config.NonEmptyString("DATA_DIR").pipe(Config.withDefault(file.dataDir)),
    discord: Config.all({
      botToken: Config.schema(BotToken, "DISCORD_BOT_TOKEN").pipe(
        Config.withDefault(file.discord.botToken),
      ),
      guildId: Config.schema(DiscordId, "DISCORD_GUILD_ID").pipe(
        Config.withDefault(file.discord.guildId),
      ),
      alertsChannelId: Config.schema(DiscordId, "DISCORD_ALERTS_CHANNEL_ID").pipe(
        Config.withDefault(file.discord.alertsChannelId),
      ),
      dreamLogChannelId: Config.schema(DiscordId, "DISCORD_DREAM_LOG_CHANNEL_ID").pipe(
        Config.withDefault(file.discord.dreamLogChannelId),
      ),
      allowedUserIds: Config.Array(
        Schema.Trim.pipe(Schema.decodeTo(DiscordId)),
        "ALLOWED_USER_IDS",
      ).pipe(Config.withDefault(file.discord.allowedUserIds)),
    }),
    models: Config.succeed(file.models),
    dream: Config.succeed(file.dream),
    t3: Config.all({
      mcpUrl: Config.schema(McpUrl, "T3_MCP_URL").pipe(Config.withDefault(file.t3.mcpUrl)),
      mcpToken: Config.schema(T3Token, "T3_MCP_TOKEN").pipe(Config.withDefault(file.t3.mcpToken)),
    }),
    browse: Config.all({
      command: Config.NonEmptyString("BROWSE_COMMAND").pipe(
        Config.withDefault(file.browse.command),
      ),
      args: Config.succeed(file.browse.args),
      timeoutSeconds: Config.succeed(file.browse.timeoutSeconds),
    }),
    heartbeatUrl: Config.schema(HeartbeatUrl, "HEARTBEAT_URL").pipe(
      Config.withDefault(file.heartbeatUrl),
    ),
  });

const loadConfig = Effect.fnUntraced(function* (baseDir: string, defaultConfigFile: string) {
  const path = yield* Path.Path;
  const file = yield* readConfigFile(baseDir, defaultConfigFile);
  const config = yield* envOverlay(file).pipe(toEnvError);
  if (!LOOPBACK_HOSTS.has(config.host)) {
    return yield* new ConfigError({
      message: `host must be a loopback address (127.0.0.1, ::1, or localhost), got "${config.host}"`,
    });
  }
  const { schedule } = config.dream;
  if (schedule !== null) {
    const parsed = parseDreamSchedule(schedule);
    if (Result.isFailure(parsed)) {
      return yield* new ConfigError({
        message: `dream.schedule "${schedule}" is not a valid cron expression: ${parsed.failure}`,
      });
    }
  }
  if (config.heartbeatUrl !== undefined && !isHttpUrl(Redacted.value(config.heartbeatUrl))) {
    return yield* new ConfigError({ message: "heartbeatUrl must be an http:// or https:// URL" });
  }
  const { command } = config.browse;
  return {
    ...config,
    dataDir: resolvePath(baseDir, config.dataDir, path),
    browse: {
      ...config.browse,
      command: command === undefined ? undefined : expandHome(command, path),
    },
  };
});

export class AppConfig extends Context.Service<
  AppConfig,
  Effect.Success<ReturnType<typeof loadConfig>>
>()("@beansie/server/AppConfig") {
  static readonly layerFrom = (baseDir: string, defaultConfigFile = DEFAULT_CONFIG_FILE) =>
    Layer.effect(AppConfig, loadConfig(baseDir, defaultConfigFile));

  static readonly layer = AppConfig.layerFrom(REPO_ROOT);
}
