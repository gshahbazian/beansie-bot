import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { ConfigProvider, Effect, FileSystem, Layer, Path, Redacted } from "effect";
import { describe, expect, it } from "vitest";

import { AppConfig, ConfigError } from "./config.ts";

const EXAMPLE_CONFIG = fileURLToPath(new URL("../../../config.example.yaml", import.meta.url));
const INSTALL_LAUNCHD = fileURLToPath(
  new URL("../../../scripts/install-launchd.sh", import.meta.url),
);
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
      browse: { command: undefined, args: ["mcp"], timeoutSeconds: 60 },
      heartbeatUrl: undefined,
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

  it("expands the browse command, bounds its timeout, and never echoes the heartbeat URL", async () => {
    const { config } = await Effect.runPromise(
      load({
        yaml: 'browse:\n  command: "~/.local/bin/browse"\n  timeoutSeconds: 300\n',
        env: { HEARTBEAT_URL: "https://hc-ping.example/secret-check" },
      }),
    );
    expect(config.browse).toEqual({
      command: `${homedir()}/.local/bin/browse`,
      args: ["mcp"],
      timeoutSeconds: 300,
    });
    expect(String(config.heartbeatUrl)).not.toContain("secret-check");
    expect(config.heartbeatUrl && Redacted.value(config.heartbeatUrl)).toBe(
      "https://hc-ping.example/secret-check",
    );

    const bare = await Effect.runPromise(load({ env: { BROWSE_COMMAND: "browse" } }));
    expect(bare.config.browse.command).toBe("browse");

    const timeout = await Effect.runPromise(
      Effect.flip(load({ yaml: "browse:\n  timeoutSeconds: 301\n" })),
    );
    expect(timeout.message).toContain('["timeoutSeconds"]');

    const badUrl = await Effect.runPromise(
      Effect.flip(load({ yaml: 'heartbeatUrl: "ftp://hc-ping.example/secret-check"\n' })),
    );
    expect(badUrl).toBeInstanceOf(ConfigError);
    expect(badUrl.message).toContain("heartbeatUrl must be an http:// or https:// URL");
    expect(badUrl.message).not.toContain("secret-check");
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

describe("install-launchd.sh", () => {
  it.skipIf(process.platform !== "darwin")(
    "renders a plist that passes plutil -lint without touching LaunchAgents",
    () => {
      const home = mkdtempSync(`${tmpdir()}/beansie-home-`);
      try {
        const result = spawnSync(INSTALL_LAUNCHD, ["--dry-run"], {
          encoding: "utf8",
          env: { ...process.env, HOME: home, CONFIG_PATH: "~/beansie & <bot>.yaml" },
        });
        expect(result.status).toBe(0);
        expect(result.stderr).toContain(": OK");
        expect(result.stdout).toContain("<string>com.beansie-bot.server</string>");
        expect(result.stdout).toContain(`${home}/Applications/Beansie.app/Contents/MacOS/Beansie`);
        expect(result.stdout).toContain("<key>AssociatedBundleIdentifiers</key>");
        expect(result.stdout).toContain("<string>~/beansie &amp; &lt;bot&gt;.yaml</string>");
        expect(result.stdout).not.toContain("__");
        expect(existsSync(`${home}/Library`)).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "launches the pinned server and waits for its graceful shutdown",
    () => {
      const dir = mkdtempSync(`${tmpdir()}/beansie launcher-`);
      const app = `${dir}/Beansie.app`;
      try {
        mkdirSync(`${dir}/packages/server/src`, { recursive: true });
        symlinkSync(
          fileURLToPath(new URL("../../../node_modules", import.meta.url)),
          `${dir}/node_modules`,
        );
        writeFileSync(
          `${dir}/packages/server/src/index.ts`,
          `
          process.on("SIGTERM", () => {
            console.log(process.env.CONFIG_PATH);
            process.exit(23);
          });
          setTimeout(() => process.exit(1), 5000);
          process.kill(process.ppid, "SIGTERM");
        `,
        );
        const build = spawnSync(
          fileURLToPath(new URL("../../../scripts/build-launcher.sh", import.meta.url)),
          [app, dir, process.execPath],
          { encoding: "utf8", env: { ...process.env, IDENTITY: "-" } },
        );
        expect(build.status, build.stderr).toBe(0);
        const result = spawnSync(`${app}/Contents/MacOS/Beansie`, [], {
          encoding: "utf8",
          timeout: 10_000,
          env: { ...process.env, CONFIG_PATH: "test.yaml", NODE_OPTIONS: "--invalid-option" },
        });
        expect(result.status, result.stderr).toBe(23);
        expect(result.stdout.trim()).toBe("test.yaml");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
