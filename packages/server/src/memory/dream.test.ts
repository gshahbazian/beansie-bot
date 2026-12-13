import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  ConfigProvider,
  Context,
  DateTime,
  Effect,
  Fiber,
  FiberSet,
  FileSystem,
  Layer,
  Option,
  Schedule,
} from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { describe, expect, it } from "vitest";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { ChildProcessSpawner } from "effect/process";

import { BeansieMcpService } from "../mcp/service.ts";
import { BrowseService } from "../browse/client.ts";
import { AppConfig } from "../config.ts";
import { runScoped, waitUntil } from "../discord/testing.ts";
import { claudeCliProvider } from "../runtime/cli-providers/claude.ts";
import { CliStatusBus } from "../runtime/cli-providers/status.ts";
import { HostEnvironment } from "../runtime/host-env.ts";
import { BackendRouter } from "../runtime/models.ts";
import { PiDurableService } from "../runtime/pi-durable.ts";
import { GatewayDb, gatewaySqlLayer } from "../storage/gateway-db.ts";
import { Transcripts } from "../storage/transcripts.ts";
import { T3CodeService } from "../t3/client.ts";
import { SchedulerService } from "../watchers/scheduler.ts";
import {
  DreamAlreadyRunningError,
  DreamError,
  DreamService,
  MAX_DREAM_INPUT_CHARS,
} from "./dream.ts";
import { MemoryStore } from "./store.ts";
import type { AlertSender } from "../alerts.ts";
import type { MessageRecord } from "../storage/message-record.ts";
import type { DreamOutput } from "./dream.ts";

const CHANNEL = "100000000000000010";
const ALERTS = "100000000000000020";
const DREAM_LOG = "100000000000000021";
const HOUR_MS = 3_600_000;

interface Sent {
  readonly channelId: string;
  readonly content: string;
}

const validOutput = (overrides: Partial<DreamOutput> = {}): DreamOutput => ({
  memoryMd: "# Memory\n\n- Prefers concise answers",
  projectsMd: "# Projects\n\n- beansie-bot at ~/code/beansie-bot",
  environmentMd: "# Environment\n\n- macOS with pnpm",
  shortTermMd: "# Short-Term Memory",
  changelog: "- Promoted the deploy plan",
  summary: "Recorded the deploy plan.",
  ...overrides,
});

const answer =
  (output: unknown, prompts?: Array<string>): FauxResponseFactory =>
  ({ messages }) => {
    const prompt = messages.find(({ role }) => role === "user");
    prompts?.push(typeof prompt?.content === "string" ? prompt.content : "");
    return fauxAssistantMessage(JSON.stringify(output));
  };

const mockClaude = (output: unknown) => `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
readFileSync(0, "utf8");
writeFileSync(new URL("claude-args.json", import.meta.url), JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ type: "result", result: ${JSON.stringify(JSON.stringify(output))} }) + "\\n");
`;

const setupDream = Effect.fnUntraced(function* (dreamModel = "faux/large") {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  const claudeBinary = `${baseDir}/claude.mjs`;
  yield* fs.writeFileString(claudeBinary, mockClaude(validOutput()));
  yield* fs.chmod(claudeBinary, 0o755);
  yield* fs.writeFileString(
    `${baseDir}/config.yaml`,
    `dataDir: ./data
discord:
  botToken: "test-token"
  alertsChannelId: "${ALERTS}"
  dreamLogChannelId: "${DREAM_LOG}"
models:
  default: faux/small
  dream: ${dreamModel}
`,
  );
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "small" }, { id: "large" }],
    tokensPerSecond: 1_000_000,
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const runFork = yield* FiberSet.makeRuntime<
    ChildProcessSpawner.ChildProcessSpawner,
    void,
    Error
  >();
  models.setProvider(
    claudeCliProvider({ binary: claudeBinary, defaultCwd: baseDir, runFork, onToolUse: () => {} }),
  );
  const sent: Array<Sent> = [];
  const sender: AlertSender = (channelId, payload) =>
    Effect.sync(() => sent.push({ channelId, content: payload.content }));

  const layer = DreamService.layer.pipe(
    Layer.provideMerge(PiDurableService.layer),
    Layer.provideMerge(BeansieMcpService.layerDisabled),
    Layer.provideMerge(SchedulerService.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        GatewayDb.layer,
        Transcripts.layer,
        MemoryStore.layer,
        T3CodeService.layer,
        BrowseService.layerDisabled,
      ),
    ),
    Layer.provideMerge(BackendRouter.layerModels(models)),
    Layer.provideMerge(Layer.mergeAll(CliStatusBus.layer, HostEnvironment.layerFrom(baseDir))),
    Layer.provideMerge(AppConfig.layerFrom(baseDir, "config.yaml")),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
  );

  const boot = Effect.gen(function* () {
    const services = yield* Layer.build(layer);
    const dream = Context.get(services, DreamService);
    yield* dream.attachSender(sender);
    return {
      dream,
      db: Context.get(services, GatewayDb),
      store: Context.get(services, MemoryStore),
      pi: Context.get(services, PiDurableService),
    };
  });

  const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    effect.pipe(Effect.provide(gatewaySqlLayer(`${baseDir}/data/gateway.db`)));

  return { baseDir, faux, sent, boot, withSql };
});

const record = (
  id: number,
  sessionId: string,
  contentText: string,
  overrides: Partial<MessageRecord> = {},
): MessageRecord => ({
  discordMessageId: String(100_000_000_000_000_000n + BigInt(id)),
  discordChannelId: CHANNEL,
  sessionId,
  entryId: `entry-${id}`,
  role: "user",
  contentText,
  createdAt: DateTime.makeUnsafe("2026-12-08T12:00:00.000Z"),
  ...overrides,
});

const makeGate = () => {
  const { promise: opened, resolve: release } = Promise.withResolvers<void>();
  const state = { reached: false };
  const blockingAnswer =
    (output: unknown): FauxResponseFactory =>
    async () => {
      state.reached = true;
      await opened;
      return fauxAssistantMessage(JSON.stringify(output));
    };
  return { state, release: () => release(), blockingAnswer };
};

const hoursAgo = (hours: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.now() - hours * HOUR_MS));

const readFile = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(path));

describe("DreamService", () => {
  it("consolidates rowid-ordered batches by session, validates output, and commits with a trailer", async () => {
    const program = Effect.gen(function* () {
      const { baseDir, faux, sent, boot } = yield* setupDream();
      const { dream, db, store, pi } = yield* boot;
      const root = `${baseDir}/data/memory`;
      const git = (...args: ReadonlyArray<string>) =>
        store.withLock((locked) => locked.git(...args));

      const first = yield* pi.createSession({});
      const entry = yield* pi.appendPassiveUserMessage(first, "context", { requestId: "seed" });
      const fork = yield* pi.forkSession(first, entry);
      const fresh = yield* pi.createSession({});
      yield* db.recordMessage(record(1, first, "deploy plan is blue-green"));
      yield* db.recordMessage(record(2, fresh, "after /new: try canary"));
      yield* db.recordMessage(record(3, fork, "fork idea"));
      yield* db.recordMessage(
        record(4, first, "late arrival from offline catch-up", {
          createdAt: DateTime.makeUnsafe("2026-12-07T09:00:00.000Z"),
        }),
      );
      yield* Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.writeFileString(`${root}/projects.md`, "# Projects\n\n- manual edit\n"),
      );

      const prompts: Array<string> = [];
      const longSummary = `Recorded the deploy plan. ${"detail ".repeat(450)}`;
      faux.setResponses([
        answer({ ...validOutput(), extra: "nope" }),
        answer(validOutput({ summary: "   " })),
        answer(
          validOutput({ summary: longSummary, shortTermMd: "# Short-Term Memory\n\n- canary" }),
          prompts,
        ),
        answer(validOutput({ changelog: "- Pruned short-term" })),
      ]);

      for (const runId of [1, 2]) {
        const failure = yield* Effect.flip(dream.runNow());
        expect(failure).toBeInstanceOf(DreamError);
        expect(failure).toMatchObject({ reason: "invalid_output", runId });
        expect(sent.at(-1)).toEqual({
          channelId: ALERTS,
          content: expect.stringContaining(
            `run #${runId} failed (invalid_output): Dream model returned invalid output`,
          ),
        });
      }
      expect((yield* db.getDreamState()).lastProcessedRowid).toBe(0);
      expect(yield* git("log", "-1", "--format=%s")).toMatch(
        /^chore\(memory\): pre-dream snapshot/u,
      );

      const result = yield* dream.runNow();
      expect(result).toMatchObject({ runId: 3, status: "completed", hasMore: false });
      expect(result.gitCommitSha).toBe(yield* git("rev-parse", "HEAD"));
      expect(result.diffStat).toContain("MEMORY.md");
      expect(yield* git("log", "-1", "--format=%B")).toContain("Dream-Run-Id: 3");
      expect(yield* readFile(`${root}/MEMORY.md`)).toBe("# Memory\n\n- Prefers concise answers\n");
      expect((yield* db.getDreamState()).lastProcessedRowid).toBe(4);

      const prompt = prompts[0] ?? "";
      expect(prompt).toContain("- manual edit");
      const firstSession = prompt.indexOf(`<session id="${first}">`);
      expect(prompt.indexOf("deploy plan")).toBeLessThan(prompt.indexOf("late arrival"));
      expect(prompt.slice(firstSession, prompt.indexOf("</session>", firstSession))).toContain(
        "late arrival",
      );
      expect(prompt).toContain(`<session id="${fresh}">`);
      expect(prompt).toContain(`<session id="${fork}" parent="${first}" fork_entry="${entry}">`);

      const reports = sent.filter(({ channelId }) => channelId === DREAM_LOG);
      expect(reports.length).toBeGreaterThan(1);
      expect(reports.every(({ content }) => content.length <= 2000)).toBe(true);
      expect(reports.map(({ content }) => content).join("")).toContain(
        `\`${result.gitCommitSha?.slice(0, 12)}\``,
      );

      const second = yield* dream.runNow();
      expect(second).toMatchObject({ runId: 4, status: "completed" });
      expect((yield* db.getDreamState()).lastProcessedRowid).toBe(4);
      const log = yield* readFile(
        `${root}/dream-log/${DateTime.formatIsoDateUtc(yield* DateTime.now)}.md`,
      );
      expect(log).toContain("(run #3)");
      expect(log).toContain("(run #4)\n\n- Pruned short-term");

      const headBefore = yield* git("rev-parse", "HEAD");
      const reportCount = sent.length;
      expect(yield* dream.runNow()).toMatchObject({ runId: 5, status: "noop" });
      expect(yield* git("rev-parse", "HEAD")).toBe(headBefore);
      expect(sent).toHaveLength(reportCount);
    });

    await runScoped(program);
  }, 30_000);

  it("advances through oversized backlogs one bounded batch at a time", async () => {
    const program = Effect.gen(function* () {
      const { faux, boot } = yield* setupDream();
      const { dream, db } = yield* boot;
      const sizes = [130_000, 50_000, 50_000, 30_000];
      for (const [index, size] of sizes.entries()) {
        yield* db.recordMessage(record(index + 1, "session-1", "x".repeat(size)));
      }
      const prompts: Array<string> = [];
      faux.setResponses([1, 2, 3].map(() => answer(validOutput(), prompts)));

      const runs = [];
      for (const _ of [1, 2, 3]) {
        const { hasMore } = yield* dream.runNow();
        runs.push({ hasMore, cursor: (yield* db.getDreamState()).lastProcessedRowid });
      }
      expect(runs).toEqual([
        { hasMore: true, cursor: 1 },
        { hasMore: true, cursor: 3 },
        { hasMore: false, cursor: 4 },
      ]);
      expect(prompts[0]).toContain("[truncated]");
      for (const prompt of prompts) {
        const transcript = prompt.slice(
          prompt.indexOf("<conversations>"),
          prompt.indexOf("</conversations>"),
        );
        expect(transcript.length).toBeLessThan(MAX_DREAM_INPUT_CHARS + 500);
      }
    });

    await runScoped(program);
  }, 30_000);

  it("runs on a CLI model without tools", async () => {
    const program = Effect.gen(function* () {
      const { baseDir, boot } = yield* setupDream("cli-claude/default");
      const { dream, db } = yield* boot;
      yield* db.recordMessage(record(1, "session-1", "remember the canary"));

      expect(yield* dream.runNow()).toMatchObject({ runId: 1, status: "completed" });
      const args = yield* readFile(`${baseDir}/claude-args.json`);
      expect(args).toContain('"--tools","","--strict-mcp-config"');
      expect(args).not.toContain("--dangerously-skip-permissions");
      expect(args).not.toContain("--mcp-config");
    });

    await runScoped(program);
  }, 30_000);

  it("reports the provider error when the dream model fails", async () => {
    const program = Effect.gen(function* () {
      const { faux, sent, boot } = yield* setupDream();
      const { dream, db } = yield* boot;
      yield* db.recordMessage(record(1, "session-1", "remember the canary"));
      faux.setResponses([
        fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "Provider is not configured: anthropic",
        }),
      ]);

      const failure = yield* Effect.flip(dream.runNow());
      expect(failure).toMatchObject({ reason: "model_failed", runId: 1 });
      expect(failure.message).toBe(
        "Dream model call failed: Provider is not configured: anthropic",
      );
      expect(sent.at(-1)?.content).toBe(
        "⚠️ Nightly dream run #1 failed (model_failed): Dream model call failed: Provider is not configured: anthropic",
      );
    });

    await runScoped(program);
  }, 30_000);

  it("refuses to overwrite memory that changed while the model was running", async () => {
    const program = Effect.gen(function* () {
      const { baseDir, faux, sent, boot } = yield* setupDream();
      const { dream, db, store } = yield* boot;
      yield* db.recordMessage(record(1, "session-1", "remember the canary"));
      faux.setResponses([
        async () => {
          await Effect.runPromise(store.appendShortTerm({ note: "noted mid-dream" }));
          return fauxAssistantMessage(JSON.stringify(validOutput()));
        },
      ]);

      const headBefore = yield* store.withLock((locked) => locked.git("rev-parse", "HEAD"));
      const failure = yield* Effect.flip(dream.runNow());
      expect(failure).toMatchObject({ reason: "memory_changed_during_run", runId: 1 });
      expect(yield* store.withLock((locked) => locked.git("rev-parse", "HEAD"))).toBe(headBefore);
      expect(yield* readFile(`${baseDir}/data/memory/short-term.md`)).toContain("noted mid-dream");
      expect((yield* db.getDreamState()).lastProcessedRowid).toBe(0);
      expect(sent).toEqual([
        {
          channelId: ALERTS,
          content:
            "⚠️ Nightly dream run #1 failed (memory_changed_during_run): Memory changed while the dream model was running",
        },
      ]);
    });

    await runScoped(program);
  }, 30_000);

  it("reconciles runs interrupted by a crash when it starts again", async () => {
    const program = Effect.gen(function* () {
      const { baseDir, boot, withSql } = yield* setupDream();
      const fs = yield* FileSystem.FileSystem;
      const root = `${baseDir}/data/memory`;
      const runStatuses = withSql(
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`SELECT id, status, error_code FROM dream_runs ORDER BY id`,
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { db, store } = yield* boot;
          yield* db.recordMessage(record(1, "session-1", "one"));
          yield* db.recordMessage(record(2, "session-1", "two"));
          const baseSha = yield* store.withLock((locked) => locked.git("rev-parse", "HEAD"));
          const run = yield* db.startDreamRun({ baseSha, batchStartRowid: 1, batchEndRowid: 2 });
          yield* db.markDreamRunApplying(run.id);
          yield* fs.writeFileString(`${root}/MEMORY.md`, "# Memory\n\n- recovered\n");
          yield* store.withLock((locked) =>
            Effect.andThen(
              locked.git("add", "-A"),
              locked.git(
                "commit",
                "-q",
                "-m",
                "chore(memory): dream",
                "-m",
                `Dream-Run-Id: ${run.id}`,
              ),
            ),
          );
          yield* fs.writeFileString(`${root}/.git/index.lock`, "");
          yield* fs.writeFileString(`${root}/MEMORY.md.tmp`, "partial");
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { db, store } = yield* boot;
          const head = yield* store.withLock((locked) => locked.git("rev-parse", "HEAD"));
          expect(Option.getOrThrow(yield* db.getLastCompletedDreamRun())).toMatchObject({
            id: 1,
            gitCommitSha: head,
          });
          expect((yield* db.getDreamState()).lastProcessedRowid).toBe(2);
          expect(yield* fs.exists(`${root}/.git/index.lock`)).toBe(false);
          expect(yield* fs.exists(`${root}/MEMORY.md.tmp`)).toBe(false);

          const run = yield* db.startDreamRun({
            baseSha: head,
            batchStartRowid: 2,
            batchEndRowid: 2,
          });
          yield* db.markDreamRunApplying(run.id);
          yield* fs.writeFileString(`${root}/MEMORY.md`, "# Memory\n\n- half applied\n");
          yield* fs.writeFileString(`${root}/dream-log/2026-12-09.md`, "# Dream Log\n");
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { db, store } = yield* boot;
          expect((yield* store.snapshot).files["MEMORY.md"]).toBe("# Memory\n\n- recovered\n");
          expect(yield* fs.exists(`${root}/dream-log/2026-12-09.md`)).toBe(false);
          expect((yield* db.getDreamState()).lastProcessedRowid).toBe(2);

          const head = yield* store.withLock((locked) => locked.git("rev-parse", "HEAD"));
          const stale = yield* db.startDreamRun({
            baseSha: head,
            batchStartRowid: 2,
            batchEndRowid: 2,
          });
          yield* db.markDreamRunApplying(stale.id);
          yield* db.startDreamRun({ baseSha: head, batchStartRowid: 2, batchEndRowid: 2 });
          yield* store.appendShortTerm({ note: "written during inference" });
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { db, store } = yield* boot;
          expect(yield* db.getActiveDreamRun()).toEqual(Option.none());
          expect((yield* store.snapshot).files["short-term.md"]).toContain(
            "written during inference",
          );
        }),
      );

      expect(yield* runStatuses).toEqual([
        { id: 1, status: "completed", errorCode: null },
        { id: 2, status: "failed", errorCode: "interrupted" },
        { id: 3, status: "failed", errorCode: "interrupted" },
        { id: 4, status: "failed", errorCode: "interrupted" },
      ]);
    });

    await runScoped(program);
  }, 30_000);

  it("posts an overdue warning after 36 hours with a cooldown that survives restarts", async () => {
    const program = Effect.gen(function* () {
      const { sent, boot, withSql } = yield* setupDream();
      const overdueAlerts = () =>
        sent.filter(({ content }) => content.startsWith("⏰ Nightly dream is overdue"));

      yield* Effect.scoped(boot);
      yield* withSql(
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`UPDATE dream_state SET enabled_at = ${hoursAgo(40)}`,
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { dream } = yield* boot;
          yield* waitUntil(() => overdueAlerts().length === 1);
          yield* dream.checkOverdue;
        }),
      );
      expect(overdueAlerts()).toEqual([
        {
          channelId: ALERTS,
          content: expect.stringMatching(
            /^⏰ Nightly dream is overdue: no successful run in 1d 16h/u,
          ),
        },
      ]);

      yield* Effect.scoped(Effect.flatMap(boot, ({ dream }) => dream.checkOverdue));
      expect(overdueAlerts()).toHaveLength(1);

      yield* withSql(
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`UPDATE dream_state SET last_overdue_alert_at = ${hoursAgo(25)}`,
        ),
      );
      yield* Effect.scoped(Effect.flatMap(boot, ({ dream }) => dream.checkOverdue));
      expect(overdueAlerts()).toHaveLength(2);
    });

    await runScoped(program);
  }, 30_000);

  it("keeps a run going after its caller is interrupted and rejects concurrent runs", async () => {
    const program = Effect.gen(function* () {
      const { faux, boot } = yield* setupDream();
      const { dream, db, store } = yield* boot;
      yield* db.recordMessage(record(1, "session-1", "remember the canary"));
      const gate = makeGate();
      faux.setResponses([gate.blockingAnswer(validOutput())]);

      const caller = yield* Effect.forkChild(dream.runNow());
      yield* waitUntil(() => gate.state.reached);
      expect(yield* Effect.flip(dream.runNow())).toBeInstanceOf(DreamAlreadyRunningError);
      yield* Fiber.interrupt(caller);
      gate.release();

      yield* dream.status().pipe(
        Effect.repeat({
          until: (current) => !current.isRunning,
          schedule: Schedule.spaced("10 millis"),
        }),
        Effect.timeout("10 seconds"),
      );
      expect(Option.getOrThrow(yield* db.getLastCompletedDreamRun())).toMatchObject({ id: 1 });
      expect(yield* db.getActiveDreamRun()).toEqual(Option.none());
      expect((yield* db.getDreamState()).lastProcessedRowid).toBe(1);
      expect(yield* store.withLock((locked) => locked.git("log", "-1", "--format=%B"))).toContain(
        "Dream-Run-Id: 1",
      );
    });

    await runScoped(program);
  }, 30_000);

  it("fires on its cron schedule and stops once the schedule is disabled", async () => {
    const program = Effect.gen(function* () {
      const { boot } = yield* setupDream();
      yield* TestClock.setTime(Date.now());
      const { dream, db } = yield* boot;
      const lastRunId = db
        .getLastCompletedDreamRun()
        .pipe(Effect.map((run) => Option.getOrNull(run)?.id ?? null));
      const settle = Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 300);
          }),
      );

      expect(yield* lastRunId).toBeNull();
      yield* TestClock.adjust("25 hours");
      yield* TestClock.withLive(
        lastRunId.pipe(
          Effect.repeat({ until: (id) => id === 1, schedule: Schedule.spaced("10 millis") }),
          Effect.timeout("10 seconds"),
        ),
      );

      yield* dream.updateSchedule({ enabled: false });
      yield* TestClock.adjust("48 hours");
      yield* settle;
      expect(yield* lastRunId).toBe(1);
    }).pipe(Effect.provide(TestClock.layer()));

    await runScoped(program);
  }, 30_000);
});
