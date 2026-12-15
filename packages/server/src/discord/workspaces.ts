import { ChannelType } from "discord.js";
import { Context, Effect, FileSystem, Layer, Option, Path } from "effect";

import { AppConfig } from "../config.ts";
import { getPrompt } from "../prompts.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import { RequestRejected } from "./transport.ts";
import type { DiscordChannel } from "./transport.ts";

export interface FreshTarget {
  readonly id?: string;
  readonly type?: DiscordChannel["type"];
  readonly name: string;
  readonly parent: Pick<NonNullable<DiscordChannel["parent"]>, "id" | "name"> | null;
}

const README_BYTES = 4096;

const directoryName = (name: string | null) =>
  name
    ?.toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, 100) || "channel";

const makeWorkspaces = Effect.gen(function* () {
  const { dataDir } = yield* AppConfig;
  const db = yield* GatewayDb;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(dataDir, "channels");

  const allocate = Effect.fnUntraced(function* (id: string, name: string | null) {
    const existing = yield* db.getWorkspace(id);
    if (Option.isSome(existing)) {
      return path.join(root, existing.value);
    }
    yield* fs.makeDirectory(root, { recursive: true });
    const base = directoryName(name);
    for (const directory of [base, `${base}-${id}`]) {
      const cwd = path.join(root, directory);
      const reserved = yield* db
        .reserveWorkspace(id, directory, fs.makeDirectory(cwd))
        .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(false)));
      if (reserved) {
        return cwd;
      }
      const winner = yield* db.getWorkspace(id);
      if (Option.isSome(winner)) {
        return path.join(root, winner.value);
      }
    }
    return yield* new RequestRejected({
      message: `No free workspace directory for channel ${id}.`,
    });
  });

  const directory = Effect.fnUntraced(
    function* (target: FreshTarget) {
      const { id, name } = target.parent ?? target;
      if (
        id === undefined ||
        (target.parent === null &&
          target.type !== undefined &&
          target.type !== ChannelType.GuildText)
      ) {
        return yield* new RequestRejected({ message: "Missing workspace channel ID." });
      }
      const cwd = yield* allocate(id, name);
      const info = yield* fs.lstat(cwd).pipe(
        Effect.catchReason("PlatformError", "NotFound", () =>
          Effect.fail(
            new RequestRejected({
              message: `Channel workspace missing. Restore ${cwd} or recreate the directory to start over.`,
            }),
          ),
        ),
      );
      if (info.type !== "Directory") {
        return yield* new RequestRejected({ message: `Expected a workspace directory at ${cwd}.` });
      }
      yield* fs.access(`${cwd}/.`, { readable: true, writable: true });
      return cwd;
    },
    Effect.catchTag("PlatformError", (error) =>
      Effect.fail(
        new RequestRejected({ message: `Channel workspace unavailable. ${error.message}` }),
      ),
    ),
  );

  const instructions = Effect.fnUntraced(
    function* (cwd: string) {
      const intro = getPrompt("discord/workspace");
      const readme = path.join(cwd, "README.md");
      if ((yield* fs.lstat(readme)).type !== "File") {
        return intro;
      }
      const file = yield* fs.open(readme, { noFollow: true });
      const bytes = yield* file.readAlloc(README_BYTES);
      return Option.match(bytes, {
        onNone: () => intro,
        onSome: (data) =>
          `${intro}\n\n## Workspace README.md\n\n${new TextDecoder().decode(data, { stream: true })}`,
      });
    },
    Effect.scoped,
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed(getPrompt("discord/workspace")),
    ),
    Effect.mapError(
      (error) =>
        new RequestRejected({ message: `Could not read workspace README. ${error.message}` }),
    ),
  );

  const prepare = Effect.fnUntraced(function* (target: FreshTarget) {
    const cwd = yield* directory(target);
    return { cwd, instructions: yield* instructions(cwd) };
  });

  return { directory, instructions, prepare };
});

export class ChannelWorkspaces extends Context.Service<
  ChannelWorkspaces,
  Effect.Success<typeof makeWorkspaces>
>()("@beansie/server/discord/ChannelWorkspaces") {
  static readonly layer = Layer.effect(ChannelWorkspaces, makeWorkspaces);
}
