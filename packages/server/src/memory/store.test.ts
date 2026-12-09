import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Option } from "effect";
import { describe, expect, it } from "vitest";

import { byteLength, lineCount, MAX_TOTAL_BYTES, MemoryStore } from "./store.ts";

const runStore = <A, E>(
  effect: (root: string) => Effect.Effect<A, E, MemoryStore | FileSystem.FileSystem>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = `${yield* fs.makeTempDirectoryScoped()}/memory`;
      return yield* effect(root).pipe(Effect.provide(MemoryStore.layerAt(root)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

describe("MemoryStore", () => {
  it("initializes a git-backed memory folder and commits edits made outside the store", async () => {
    await runStore((root) =>
      Effect.gen(function* () {
        const store = yield* MemoryStore;
        const fs = yield* FileSystem.FileSystem;

        const git = (...args: ReadonlyArray<string>) =>
          store.withLock((locked) => locked.git(...args));

        expect(yield* fs.readDirectory(root)).toEqual(
          expect.arrayContaining([
            ".git",
            ".gitignore",
            "MEMORY.md",
            "projects.md",
            "environment.md",
            "short-term.md",
            "dream-log",
          ]),
        );
        expect(yield* git("log", "--format=%an <%ae> %s")).toBe(
          "beansie-bot <beansie-bot@local> chore(memory): initialize memory",
        );
        expect(yield* git("config", "--local", "user.email")).toBe("beansie-bot@local");

        yield* fs.writeFileString(`${root}/projects.md`, "# Projects\n\n- beansie-bot\n");
        expect((yield* store.snapshot).prompt["projects.md"]).toBe("# Projects\n\n- beansie-bot");

        const sha = yield* store.commitAll("chore(memory): pre-dream snapshot");
        expect(Option.getOrThrow(sha)).toBe(yield* git("rev-parse", "HEAD"));
        expect(yield* git("status", "--porcelain")).toBe("");
        expect(yield* store.commitAll("chore(memory): nothing")).toEqual(Option.none());
      }),
    );
  });

  it("rejects writes over any budget and caps manually edited files in prompts", async () => {
    await runStore((root) =>
      Effect.gen(function* () {
        const store = yield* MemoryStore;
        const fs = yield* FileSystem.FileSystem;

        const tooManyLines = `# Memory\n${"- fact\n".repeat(250)}`;
        const lineError = yield* Effect.flip(store.writeFiles({ "MEMORY.md": tooManyLines }));
        expect(lineError).toMatchObject({ reason: "over_budget" });
        expect(lineError.message).toContain("MEMORY.md would have 251 lines (limit 250)");

        yield* store.writeFiles({
          "MEMORY.md": `# Memory\n${"m".repeat(16_000)}\n`,
          "projects.md": `# Projects\n${"p".repeat(7000)}\n`,
        });
        const totalError = yield* Effect.flip(
          store.appendShortTerm({ note: "n".repeat(1500), section: "Focus" }),
        );
        expect(totalError.message).toMatch(/^memory would total \d+ bytes \(limit 24000\)$/u);
        expect((yield* store.snapshot).files["short-term.md"]).toBe("# Short-Term Memory\n");

        const saved = yield* store.appendShortTerm({
          note: "Ship  Phase 2A\ntoday",
          section: "## Focus",
        });
        expect(saved.files["short-term.md"]).toMatch(
          /^# Short-Term Memory\n\n## Focus\n- \[\d{4}-\d{2}-\d{2}\] Ship Phase 2A today\n$/u,
        );

        const nearByteBoundary = `${"a".repeat(16_120)}\n${"b\n".repeat(248)}c\nd\n`;
        const exactMaxLinesOverBytes = `${"x\n".repeat(249)}${"y".repeat(16_200)}`;
        yield* fs.writeFileString(`${root}/MEMORY.md`, nearByteBoundary);
        yield* fs.writeFileString(`${root}/projects.md`, exactMaxLinesOverBytes);
        yield* fs.writeFileString(`${root}/environment.md`, "é".repeat(20_000));
        yield* fs.writeFileString(`${root}/short-term.md`, "- line\n".repeat(400));
        const { prompt } = yield* store.snapshot;
        expect(lineCount(prompt["MEMORY.md"])).toBeLessThanOrEqual(250);
        expect(byteLength(prompt["MEMORY.md"])).toBeLessThanOrEqual(16_384);
        expect(lineCount(prompt["projects.md"])).toBeLessThanOrEqual(250);
        expect(byteLength(prompt["projects.md"])).toBeLessThanOrEqual(16_384);
        expect(byteLength(prompt["environment.md"])).toBeLessThanOrEqual(16_384);
        expect(lineCount(prompt["short-term.md"])).toBeLessThanOrEqual(150);
        const total = Object.values(prompt).reduce((sum, text) => sum + byteLength(text), 0);
        expect(total).toBeLessThanOrEqual(MAX_TOTAL_BYTES);

        yield* fs.writeFileString(`${root}/MEMORY.md`, tooManyLines);
        yield* fs.writeFileString(`${root}/projects.md`, "# Projects\n");
        yield* fs.writeFileString(`${root}/environment.md`, "# Environment\n");
        yield* fs.writeFileString(`${root}/short-term.md`, "# Short-Term Memory\n");
        const noted = yield* store.appendShortTerm({ note: "Still works" });
        expect(noted.files["short-term.md"]).toContain("Still works");
      }),
    );
  });
});
