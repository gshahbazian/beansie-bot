import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { ConfigProvider, Effect, FileSystem, Layer, Path, Redacted } from "effect";
import { describe, expect, it } from "vitest";

import { AppConfig, ConfigError } from "./config.ts";

const EXAMPLE_CONFIG = fileURLToPath(new URL("../../../config.example.yaml", import.meta.url));
const FILE_USER = "111111111111111111";
const ENV_USERS = ["222222222222222222", "333333333333333333"];

const load = (options: { env?: Record<string, string>; yaml?: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    if (options.yaml !== undefined) {
      yield* fs.writeFileString(path.join(baseDir, "config.yaml"), options.yaml);
    }

    const config = yield* Effect.provide(
      AppConfig,
      AppConfig.layerFrom(baseDir, "config.yaml").pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(options.env ?? {}))),
      ),
    );
    return { baseDir, config };
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("AppConfig", () => {
  it("boots on defaults with no config file or Discord credentials", async () => {
    const { config } = await Effect.runPromise(load({}));

    expect(config).toEqual({
      host: "127.0.0.1",
      port: 4242,
      dataDir: `${homedir()}/.local/share/beansie-bot`,
      discord: { botToken: undefined, guildId: undefined, allowedUserIds: [] },
      models: {
        default: "google/gemini-4-neon",
        dream: "anthropic/claude-opus-5-5",
        channels: {},
      },
      dream: { schedule: "0 3 * * *" },
      t3: { mcpUrl: undefined, mcpToken: undefined },
    });
  });

  it("overlays environment variables on config.yaml and expands home paths", async () => {
    const { config } = await Effect.runPromise(
      load({
        yaml: `
host: "localhost"
port: 5000
discord:
  botToken: "file-token"
  guildId: "444444444444444444"
  allowedUserIds: ["${FILE_USER}"]
models:
  channels:
    coding: "anthropic/claude-opus-5-5"
`,
        env: {
          PORT: "6000",
          DATA_DIR: "~/beansie-data",
          DISCORD_BOT_TOKEN: "env-token",
          DISCORD_ALERTS_CHANNEL_ID: "555555555555555555",
          ALLOWED_USER_IDS: ENV_USERS.join(", "),
          T3_MCP_URL: "http://127.0.0.1:3773/mcp",
          T3_MCP_TOKEN: "t3-token",
        },
      }),
    );

    expect(config).toMatchObject({
      host: "localhost",
      port: 6000,
      dataDir: `${homedir()}/beansie-data`,
      discord: {
        guildId: "444444444444444444",
        alertsChannelId: "555555555555555555",
        allowedUserIds: ENV_USERS,
      },
      models: {
        default: "google/gemini-4-neon",
        channels: { coding: "anthropic/claude-opus-5-5" },
      },
      t3: { mcpUrl: "http://127.0.0.1:3773/mcp" },
    });
    expect(config.t3.mcpToken && Redacted.value(config.t3.mcpToken)).toBe("t3-token");
    expect(config.discord.botToken && Redacted.value(config.discord.botToken)).toBe("env-token");
  });

  it("accepts config.example.yaml through CONFIG_PATH and empty YAML sections", async () => {
    const { config } = await Effect.runPromise(load({ env: { CONFIG_PATH: EXAMPLE_CONFIG } }));
    expect(config.models.channels.research).toBe("openai/gpt-6.2-sol");

    const { config: emptySections } = await Effect.runPromise(
      load({ yaml: "discord:\nmodels:\n  channels:\n" }),
    );
    expect(emptySections.discord.allowedUserIds).toEqual([]);
    expect(emptySections.models.channels).toEqual({});
  });

  it("fails with a ConfigError naming every invalid key", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        load({
          yaml: `port: 99999\ndiscord:\n  allowedUserIds: [${FILE_USER}]\n  allowedUsers: []\nt3:\n  mcpUrl: "ftp://t3.local/mcp"`,
        }),
      ),
    );

    expect(error).toBeInstanceOf(ConfigError);
    expect(error.message).toContain("config.yaml");
    expect(error.message).toContain('["port"]');
    expect(error.message).toContain('["allowedUserIds"][0]');
    expect(error.message).toContain('["allowedUsers"]');
    expect(error.message).toContain('["mcpUrl"]');

    const syntaxError = await Effect.runPromise(
      Effect.flip(load({ yaml: "port: 5000\nport: 6000\n" })),
    );
    expect(syntaxError).toBeInstanceOf(ConfigError);
    expect(syntaxError.message).toContain("config.yaml");

    const cronError = await Effect.runPromise(
      Effect.flip(load({ yaml: 'dream:\n  schedule: "not a cron"\n' })),
    );
    expect(cronError.message).toContain(
      'dream.schedule "not a cron" is not a valid cron expression',
    );
    const impossible = await Effect.runPromise(
      Effect.flip(load({ yaml: 'dream:\n  schedule: "0 3 31 2 *"\n' })),
    );
    expect(impossible.message).toContain('dream.schedule "0 3 31 2 *" is not a valid cron');
  });
});
