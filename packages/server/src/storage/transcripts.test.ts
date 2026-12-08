import { NodeServices } from "@effect/platform-node";
import { ConfigProvider, DateTime, Effect, FileSystem, Layer, Path } from "effect";
import { describe, expect, it } from "vitest";

import { AppConfig } from "../config.ts";
import { Transcripts } from "./transcripts.ts";
import type { MessageRecord } from "./message-record.ts";

const entry = (discordMessageId: string, createdAt: string): MessageRecord => ({
  discordMessageId,
  discordChannelId: "100000000000000001",
  sessionId: "session-1",
  entryId: `entry-${discordMessageId}`,
  role: "user",
  contentText: "line one\nline two",
  createdAt: DateTime.makeUnsafe(createdAt),
});

describe("Transcripts", () => {
  it("appends to UTC daily files and reads back across the day boundary in order", async () => {
    const program = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped();

      yield* Effect.gen(function* () {
        const transcripts = yield* Transcripts;
        expect(yield* transcripts.readSince("2026-12-01T00:00:00Z")).toEqual([]);

        const morning = entry("200000000000000001", "2026-12-05T09:00:00.000Z");
        const beforeMidnight = entry("200000000000000002", "2026-12-05T23:59:59.999Z");
        const afterMidnight = entry("200000000000000003", "2026-12-06T00:00:00.000Z");
        const nextDay = entry("200000000000000004", "2026-12-06T08:00:00.000Z");
        yield* Effect.forEach(
          [morning, nextDay, beforeMidnight, afterMidnight],
          transcripts.append,
        );

        const directory = path.join(baseDir, "data", "transcripts");
        expect((yield* fs.readDirectory(directory)).toSorted()).toEqual([
          "2026-12-05.jsonl",
          "2026-12-06.jsonl",
        ]);

        expect(yield* transcripts.readSince("2026-12-05T18:59:59.999-05:00")).toEqual([
          beforeMidnight,
          afterMidnight,
          nextDay,
        ]);
      }).pipe(
        Effect.provide(
          Transcripts.layer.pipe(
            Layer.provide(AppConfig.layerFrom(baseDir, "config.yaml")),
            Layer.provide(
              ConfigProvider.layer(ConfigProvider.fromEnvRecord({ DATA_DIR: "./data" })),
            ),
          ),
        ),
      );
    });

    await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(NodeServices.layer)));
  });

  it("recovers from a truncated trailing line on append and skips corrupt lines on read", async () => {
    const program = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const first = entry("200000000000000001", "2026-12-06T09:00:00.000Z");
      const second = entry("200000000000000002", "2026-12-06T10:00:00.000Z");

      yield* Effect.gen(function* () {
        const transcripts = yield* Transcripts;
        yield* transcripts.append(first);

        const dailyFile = path.join(baseDir, "data", "transcripts", "2026-12-06.jsonl");
        const existing = yield* fs.readFileString(dailyFile);
        yield* fs.writeFileString(dailyFile, `${existing}{"truncated":`);

        yield* transcripts.append(second);
        expect(yield* transcripts.readSince("2026-12-06T00:00:00Z")).toEqual([first, second]);
      }).pipe(
        Effect.provide(
          Transcripts.layer.pipe(
            Layer.provide(AppConfig.layerFrom(baseDir, "config.yaml")),
            Layer.provide(
              ConfigProvider.layer(ConfigProvider.fromEnvRecord({ DATA_DIR: "./data" })),
            ),
          ),
        ),
      );
    });

    await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(NodeServices.layer)));
  });
});
