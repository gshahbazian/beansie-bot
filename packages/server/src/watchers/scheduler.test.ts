import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { NodeHttpServer } from "@effect/platform-node";
import { Deferred, DateTime, Effect, Layer, Option, Schedule } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, it } from "vitest";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";

import { BrowseService } from "../browse/client.ts";
import { DiscordService } from "../discord/client.ts";
import { ScheduledExecutor } from "../discord/scheduled.ts";
import {
  echoPrompts,
  getBinding,
  handle,
  longAnswer,
  recoverTurns,
  runCommand,
  runScoped,
  setupDiscord,
  waitUntil,
} from "../discord/testing.ts";
import { DiscordError, DiscordTransport } from "../discord/transport.ts";
import { BeansieApiLayer } from "../http.ts";
import type { DreamService } from "../memory/dream.ts";
import { PiDurableService } from "../runtime/pi-durable.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import { PRIVATE_THREAD_SCHEDULES, SchedulerService } from "./scheduler.ts";
import type { ScheduledJob } from "../storage/gateway-db.ts";

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

const getJob = (id: number) =>
  Effect.flatMap(GatewayDb, (db) => db.getScheduledJob(id)).pipe(Effect.map(Option.getOrThrow));

const waitForJob = (id: number, isDone: (job: ScheduledJob) => boolean) =>
  getJob(id).pipe(
    Effect.repeat({ until: isDone, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("15 seconds"),
  );

const addDueJob = Effect.fnUntraced(function* (
  job: Partial<Parameters<GatewayDb["Service"]["createScheduledJob"]>[0]> & {
    readonly discordChannelId: string;
  },
) {
  const now = yield* DateTime.now;
  return yield* Effect.flatMap(GatewayDb, (db) =>
    db.createScheduledJob({
      name: "digest",
      prompt: "Summarize what changed overnight",
      scheduleKind: "cron",
      cronExpr: "*/5 * * * *",
      runAt: null,
      threadMode: "new_thread",
      modelOverride: null,
      nextRunAt: DateTime.subtract(now, { minutes: 12 }),
      ...job,
    }),
  );
});

const serveHttp = Effect.fnUntraced(function* () {
  const services = yield* Effect.context<
    DreamService | GatewayDb | PiDurableService | SchedulerService
  >();
  const discordService = Layer.succeed(DiscordService, {
    getHealth: () => Effect.succeed({ status: "ready" as const }),
    sendChannelMessage: () => Effect.die("unused"),
    createThread: () => Effect.die("unused"),
    withChannelLock: (_channelId, effect) => effect,
  });
  const { handler, dispose } = HttpRouter.toWebHandler(
    BeansieApiLayer.pipe(
      Layer.provideMerge(HttpRouter.layer),
      Layer.provide(NodeHttpServer.layerHttpServices),
      Layer.provide(discordService),
      Layer.provide(BrowseService.layerDisabled),
      Layer.provide(Layer.succeedContext(services)),
    ),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  return Effect.fnUntraced(function* (method: string, path: string, body?: unknown) {
    const response = yield* Effect.promise(() =>
      handler(
        new Request(`http://127.0.0.1${path}`, {
          method,
          headers: { host: "127.0.0.1:4242", "content-type": "application/json" },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        }),
      ),
    );
    const text = yield* Effect.promise(() => response.text());
    const json: unknown = text === "" ? null : JSON.parse(text);
    return { status: response.status, json };
  });
});

const toolResults = (messages: ReadonlyArray<{ readonly message: Message }>) =>
  messages.flatMap(({ message }) => {
    if (message.role !== "toolResult") {
      return [];
    }
    const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
    return [{ isError: message.isError, text: text.join("") }];
  });

const callTool =
  (args: ToolCall["arguments"]): FauxResponseFactory =>
  () =>
    fauxAssistantMessage([fauxToolCall("schedule_job", args)], { stopReason: "toolUse" });

describe("SchedulerService", () => {
  it("serves the schedules API and claims due, overlapped, and manual runs atomically", async () => {
    const program = Effect.gen(function* () {
      const { discord, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      const secret = discord.addThread(general, { isPrivate: true });

      yield* Effect.gen(function* () {
        const scheduler = yield* SchedulerService;
        const call = yield* serveHttp();
        const valid = {
          channelId: general.id,
          name: "standup",
          prompt: "Post the standup agenda",
          scheduleKind: "cron",
          cronExpr: "0 9 * * 1-5",
        };

        expect((yield* call("POST", "/schedules", valid)).status).toBe(503);
        expect((yield* call("POST", "/schedules/1/run")).status).toBe(503);
        expect((yield* call("GET", "/schedules?channelId=not-a-snowflake")).status).toBe(400);

        const gate = yield* Deferred.make<void>();
        const started: Array<number> = [];
        const transport = yield* DiscordTransport;
        yield* scheduler.attachExecutor({
          fetchChannel: transport.fetchChannel,
          sendMessage: transport.sendMessage,
          execute: (job) =>
            Effect.sync(() => started.push(job.id)).pipe(
              Effect.andThen(Deferred.await(gate)),
              Effect.as("completed" as const),
            ),
        });

        const rejected = [
          { ...valid, cronExpr: "0 0 9 * * *" },
          { ...valid, cronExpr: "0 9 31 2 *" },
          { ...valid, scheduleKind: "once", cronExpr: undefined, runAt: "2020-01-01T00:00:00Z" },
          { ...valid, threadMode: "channel", modelOverride: "faux/large" },
          { ...valid, prompt: "x".repeat(2001) },
          { ...valid, channelId: secret.id },
          { ...valid, channelId: "not-a-snowflake" },
          { ...valid, scheduleKind: "once", cronExpr: undefined, runAt: "2028-02-31T09:00:00Z" },
          {
            ...valid,
            scheduleKind: "once",
            cronExpr: undefined,
            runAt: "9999-12-31T23:59:59-01:00",
          },
        ];
        for (const payload of rejected) {
          expect((yield* call("POST", "/schedules", payload)).status).toBe(400);
        }

        const created = yield* call("POST", "/schedules", {
          ...valid,
          modelOverride: "faux/large",
        });
        expect(created).toMatchObject({
          status: 201,
          json: { id: 1, channelId: general.id, enabled: true, lastStatus: null },
        });
        expect(created.json).toMatchObject({ nextRunAt: expect.stringMatching(ISO_UTC) });
        expect(yield* call("GET", `/schedules?channelId=${general.id}`)).toMatchObject({
          status: 200,
          json: { schedules: [{ id: 1, name: "standup" }] },
        });
        expect(yield* call("PATCH", "/schedules/1", { enabled: false, name: "x" })).toMatchObject({
          status: 400,
        });
        expect(yield* call("PATCH", "/schedules/1", { enabled: false })).toMatchObject({
          status: 200,
          json: { enabled: false, nextRunAt: null },
        });
        const resumed = yield* call("PATCH", "/schedules/1", { enabled: true });
        expect(resumed).toMatchObject({ status: 200, json: { enabled: true } });
        const resumedJob = yield* getJob(1);
        const resumedAt = yield* DateTime.now;
        expect(DateTime.isGreaterThan(resumedJob.nextRunAt ?? resumedAt, resumedAt)).toBe(true);

        const before = yield* getJob(1);
        expect(yield* call("POST", "/schedules/1/run")).toMatchObject({
          status: 202,
          json: { started: { id: 1, lastStatus: "running" } },
        });
        expect(yield* call("POST", "/schedules/1/run")).toMatchObject({ status: 409 });
        expect(yield* call("POST", "/schedules/99/run")).toMatchObject({ status: 404 });
        expect((yield* getJob(1)).nextRunAt).toEqual(before.nextRunAt);

        const cron = yield* addDueJob({ discordChannelId: general.id });
        yield* scheduler.pollDue;
        const claimed = yield* getJob(cron.id);
        const now = yield* DateTime.now;
        expect(claimed).toMatchObject({ lastStatus: "running", enabled: true });
        expect(DateTime.isGreaterThan(claimed.nextRunAt ?? now, now)).toBe(true);

        const db = yield* GatewayDb;
        const later = DateTime.add(claimed.nextRunAt ?? now, { seconds: 1 });
        const advanced = DateTime.add(later, { minutes: 5 });
        const overlap = yield* db.claimScheduledJob(
          cron.id,
          claimed.nextRunAt ?? now,
          later,
          advanced,
        );
        expect(overlap._tag).toBe("Overlapped");
        expect((yield* getJob(cron.id)).nextRunAt).toEqual(advanced);
        const stale = yield* db.claimScheduledJob(
          cron.id,
          claimed.nextRunAt ?? now,
          later,
          advanced,
        );
        expect(stale._tag).toBe("Stale");

        const runAt = DateTime.subtract(now, { minutes: 1 });
        const once = yield* addDueJob({
          discordChannelId: general.id,
          scheduleKind: "once",
          cronExpr: null,
          runAt,
          nextRunAt: runAt,
        });
        const busyOnce = yield* addDueJob({
          discordChannelId: general.id,
          scheduleKind: "once",
          cronExpr: null,
          runAt,
          nextRunAt: runAt,
        });
        yield* scheduler.runNow(busyOnce.id);
        expect((yield* getJob(busyOnce.id)).nextRunAt).toEqual(runAt);
        yield* scheduler.pollDue;
        expect(yield* getJob(once.id)).toMatchObject({
          lastStatus: "running",
          enabled: false,
          nextRunAt: null,
        });
        expect(yield* getJob(busyOnce.id)).toMatchObject({ enabled: false, nextRunAt: null });

        yield* waitUntil(() => started.length === 4);
        expect(started.toSorted((left, right) => left - right)).toEqual([
          1,
          cron.id,
          once.id,
          busyOnce.id,
        ]);
        yield* Deferred.succeed(gate, undefined);
        yield* waitForJob(busyOnce.id, (job) => job.lastStatus === "completed");
        expect(yield* call("PATCH", `/schedules/${once.id}`, { enabled: true })).toMatchObject({
          status: 400,
        });
        expect(yield* call("DELETE", "/schedules/1")).toMatchObject({ status: 200 });
        expect(yield* call("DELETE", "/schedules/1")).toMatchObject({ status: 404 });

        const due = yield* addDueJob({ discordChannelId: general.id });
        expect(yield* call("PATCH", `/schedules/${due.id}`, { enabled: true })).toMatchObject({
          status: 200,
          json: { enabled: true, nextRunAt: DateTime.formatIso(due.nextRunAt ?? due.createdAt) },
        });
        expect((yield* call("DELETE", `/schedules/${due.id}`)).status).toBe(200);
      }).pipe(Effect.scoped, Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);

  it("runs a due job triggerless in chat, logs triggers to alerts, and records real outcomes", async () => {
    const alertsChannelId = "999999999999999991";
    const program = Effect.gen(function* () {
      const { baseDir, discord, faux, layer } = yield* setupDiscord({
        DISCORD_ALERTS_CHANNEL_ID: alertsChannelId,
      });
      const alerts = discord.addChannel("alerts", alertsChannelId);
      const general = discord.addChannel("general");
      const ops = discord.addChannel("ops");
      const failure = fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom" });

      yield* Effect.gen(function* () {
        const scheduler = yield* SchedulerService;
        yield* recoverTurns;
        yield* scheduler.attachExecutor(yield* ScheduledExecutor);

        faux.setResponses([echoPrompts]);
        const fresh = yield* addDueJob({
          discordChannelId: general.id,
          modelOverride: "faux/large",
        });
        yield* scheduler.pollDue;
        const done = yield* waitForJob(fresh.id, (job) => job.lastStatus !== "running");
        expect(done).toMatchObject({
          lastStatus: "completed",
          lastError: null,
          activeMessageId: null,
        });

        const thread = [...discord.channels.values()].find(
          (channel) => channel.parent?.id === general.id,
        );
        expect(thread?.name).toMatch(/^⏰ digest - [A-Z][a-z]{2} \d{1,2}$/u);
        const [reply] = discord.botMessages(thread ?? general);
        expect(discord.botMessages(thread ?? general)).toHaveLength(1);
        expect(reply?.content).toBe("large heard [Summarize what changed overnight]");
        expect(reply?.replyTo).toBeUndefined();
        const [alertTrigger] = discord.botMessages(alerts);
        expect(alertTrigger?.content).toBe(`⏰ digest · <#${thread?.id ?? ""}>`);
        expect([...(alertTrigger?.reactions ?? [])]).toEqual(["✅"]);
        const record = yield* Effect.flatMap(GatewayDb, (db) =>
          db.getMessageByDiscordId(alertTrigger?.id ?? ""),
        );
        const triggerRecord = Option.getOrThrow(record);
        expect(triggerRecord.contentText).toBe("Summarize what changed overnight");
        const session = yield* PiDurableService.use((pi) => pi.getSession(triggerRecord.sessionId));
        expect(Option.getOrThrow(session).cwd).toBe(`${baseDir}/data/channels/general`);
        expect(yield* getBinding(thread ?? general)).toMatchObject({
          kind: "scheduled",
          modelOverride: "faux/large",
          parentChannelId: general.id,
        });
        expect(discord.botMessages(general)).toEqual([]);

        faux.setResponses([fauxAssistantMessage("NO_REPLY")]);
        const silent = yield* addDueJob({
          discordChannelId: general.id,
          name: "quiet",
          threadMode: "channel",
        });
        yield* scheduler.pollDue;
        const quietDone = yield* waitForJob(silent.id, (job) => job.lastStatus !== "running");
        expect(quietDone).toMatchObject({ lastStatus: "completed", activeMessageId: null });
        expect(discord.botMessages(general)).toEqual([]);
        const silentAlert = discord.botMessages(alerts).at(-1);
        expect(silentAlert?.content).toBe(`⏰ quiet · <#${general.id}>`);
        expect([...(silentAlert?.reactions ?? [])]).toEqual(["✅"]);

        faux.setResponses([failure, failure, failure]);
        const failing = yield* addDueJob({ discordChannelId: ops.id, threadMode: "channel" });
        yield* scheduler.pollDue;
        const failed = yield* waitForJob(failing.id, (job) => job.lastStatus !== "running");
        expect(failed).toMatchObject({ lastStatus: "failed", lastError: "failed" });
        const [errorNotice] = discord.botMessages(ops);
        expect(discord.botMessages(ops)).toHaveLength(1);
        expect(errorNotice?.content).toContain("boom");
        expect(errorNotice?.replyTo).toBeUndefined();
        const failedAlert = discord.botMessages(alerts).at(-1);
        expect(failedAlert?.content).toBe(`⏰ digest · <#${ops.id}>`);
        expect([...(failedAlert?.reactions ?? [])]).toEqual(["❌"]);

        faux.setResponses([echoPrompts]);
        discord.rejectSends = "disabled";
        const rejecting = yield* addDueJob({ discordChannelId: ops.id, threadMode: "channel" });
        yield* scheduler.pollDue;
        const undelivered = yield* waitForJob(rejecting.id, (job) => job.lastStatus !== "running");
        expect(undelivered).toMatchObject({
          lastStatus: "failed",
          lastError: "undelivered",
          activeMessageId: null,
        });
        discord.rejectSends = undefined;

        const orphan = yield* addDueJob({ discordChannelId: ops.id, threadMode: "channel" });
        discord.channels.delete(ops.id);
        yield* scheduler.pollDue;
        const lost = yield* waitForJob(orphan.id, (job) => job.lastStatus !== "running");
        expect(lost).toMatchObject({ lastStatus: "failed", activeMessageId: null });
        expect(lost.lastError).toContain("fetchChannel");
        expect(yield* Effect.flatMap(GatewayDb, (db) => db.listUnfinishedTurns())).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);

  it("reconciles interrupted runs on restart and lets turn recovery settle the rest", async () => {
    const alertsChannelId = "999999999999999992";
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord({
        DISCORD_ALERTS_CHANNEL_ID: alertsChannelId,
      });
      const alerts = discord.addChannel("alerts", alertsChannelId);
      const general = discord.addChannel("general");
      const ops = discord.addChannel("ops");
      faux.setResponses([longAnswer(20_000), longAnswer(20_000)]);

      const ids = yield* Effect.gen(function* () {
        const scheduler = yield* SchedulerService;
        yield* recoverTurns;
        yield* scheduler.attachExecutor(yield* ScheduledExecutor);
        const kept = yield* addDueJob({ discordChannelId: general.id, threadMode: "channel" });
        const deleted = yield* addDueJob({ discordChannelId: ops.id, threadMode: "channel" });
        const pending = yield* addDueJob({ discordChannelId: general.id, nextRunAt: null });
        const claimedAt = yield* DateTime.now;
        yield* Effect.flatMap(GatewayDb, (db) => db.claimManualScheduledJob(pending.id, claimedAt));
        yield* scheduler.pollDue;
        yield* waitUntil(() => discord.botMessages(general).length === 1);
        yield* waitUntil(() => discord.botMessages(ops).length === 1);
        return { kept: kept.id, deleted: deleted.id, pending: pending.id };
      }).pipe(Effect.scoped, Effect.provide(layer));

      discord.channels.delete(ops.id);
      faux.setResponses([echoPrompts, echoPrompts, echoPrompts]);

      yield* Effect.gen(function* () {
        const scheduler = yield* SchedulerService;
        expect(yield* getJob(ids.kept)).toMatchObject({ lastStatus: "running" });
        expect((yield* getJob(ids.kept)).activeMessageId).not.toBeNull();

        yield* scheduler.reconcileStartup;
        expect(yield* getJob(ids.pending)).toMatchObject({
          lastStatus: "interrupted",
          lastError: "interrupted_by_restart",
          activeMessageId: null,
        });
        expect(yield* getJob(ids.kept)).toMatchObject({ lastStatus: "running" });
        expect(yield* getJob(ids.deleted)).toMatchObject({ lastStatus: "running" });

        const db = yield* GatewayDb;
        const unsubmitted = yield* addDueJob({
          discordChannelId: general.id,
          threadMode: "channel",
          nextRunAt: null,
        });
        yield* db.claimManualScheduledJob(unsubmitted.id, yield* DateTime.now);
        const trigger = discord.send(alerts, { content: `⏰ digest · <#${general.id}>` });
        yield* db.setScheduledJobActiveMessage(unsubmitted.id, trigger.id);
        yield* db.admitTurn({
          discordMessageId: trigger.id,
          discordChannelId: general.id,
          sessionId: yield* Effect.flatMap(PiDurableService, (pi) => pi.createSession()),
        });

        yield* recoverTurns;
        const recovered = yield* waitForJob(unsubmitted.id, (job) => job.lastStatus !== "running");
        expect(recovered).toMatchObject({ lastStatus: "completed" });
        expect(discord.botMessages(general).at(-1)?.content).toBe(
          "small heard [Summarize what changed overnight]",
        );
        expect([...trigger.reactions]).toEqual(["✅"]);
        expect(yield* getJob(ids.deleted)).toMatchObject({
          lastStatus: "failed",
          lastError: "message_deleted",
          activeMessageId: null,
        });
        const kept = yield* waitForJob(ids.kept, (job) => job.lastStatus !== "running");
        expect(kept).toMatchObject({ lastStatus: "completed", activeMessageId: null });
      }).pipe(Effect.scoped, Effect.provide(layer));
    });

    await runScoped(program);
  }, 30_000);

  it("scopes schedule_job and /schedule to the owning text channel and refuses private threads", async () => {
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord();
      const general = discord.addChannel("general");
      const ops = discord.addChannel("ops");
      const thread = discord.addThread(general, { name: "planning" });
      const secret = discord.addThread(general, { isPrivate: true });

      yield* Effect.gen(function* () {
        const scheduler = yield* SchedulerService;
        const transport = yield* DiscordTransport;
        const started: Array<number> = [];
        yield* recoverTurns;
        yield* scheduler.attachExecutor({
          fetchChannel: transport.fetchChannel,
          sendMessage: transport.sendMessage,
          execute: (job) =>
            Effect.sync(() => started.push(job.id)).pipe(Effect.as("completed" as const)),
        });

        faux.setResponses([
          callTool({
            action: "add",
            name: "weekly",
            prompt: "Plan the week",
            scheduleKind: "cron",
            cronExpr: "0 9 * * 1",
          }),
          callTool({ action: "run", id: 1 }),
          fauxAssistantMessage("scheduled"),
          callTool({ action: "list" }),
          fauxAssistantMessage("cannot"),
        ]);
        yield* handle(discord.post(thread, "schedule weekly planning"));
        yield* handle(discord.post(secret, "list schedules"));

        const [job] = yield* scheduler.listJobs();
        expect(job).toMatchObject({ id: 1, discordChannelId: general.id, name: "weekly" });
        yield* waitUntil(() => started.length === 1);

        const sessionMessages = Effect.fnUntraced(function* (channelId: string) {
          const binding = yield* Effect.flatMap(GatewayDb, (db) => db.getChannelSession(channelId));
          const session = yield* Effect.flatMap(PiDurableService, (pi) =>
            pi.getSession(Option.getOrThrow(binding).sessionId),
          );
          return toolResults(Option.getOrThrow(session).messages);
        });
        expect(yield* sessionMessages(thread.id)).toMatchObject([
          { isError: false, text: expect.stringContaining(`"channelId": "${general.id}"`) },
          { isError: false, text: expect.stringContaining('"started"') },
        ]);
        expect(yield* sessionMessages(secret.id)).toEqual([
          { isError: true, text: PRIVATE_THREAD_SCHEDULES },
        ]);

        expect(yield* runCommand(secret, "schedule list")).toBe(PRIVATE_THREAD_SCHEDULES);
        expect(yield* runCommand(thread, "schedule list")).toContain("**#1** weekly");
        expect(yield* runCommand(ops, "schedule pause", { id: "1" })).toBe("No schedule #1 here.");
        expect(yield* runCommand(thread, "schedule pause", { id: "1" })).toBe(
          "⏸️ Paused schedule #1.",
        );
        expect(yield* runCommand(general, "schedule run", { id: "1" })).toBe(
          "⏰ Started schedule #1.",
        );
        yield* waitUntil(() => started.length === 2);
        expect(yield* runCommand(ops, "schedule delete", { id: "1" })).toBe("No schedule #1 here.");
        expect(yield* runCommand(general, "schedule delete", { id: "1" })).toBe(
          "🗑️ Deleted schedule #1.",
        );
      }).pipe(Effect.scoped, Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);

  it("posts schedule changes to the alerts channel without failing the change", async () => {
    const alertsChannelId = "999999999999999999";
    const program = Effect.gen(function* () {
      const { discord, faux, layer } = yield* setupDiscord({
        DISCORD_ALERTS_CHANNEL_ID: alertsChannelId,
      });
      const general = discord.addChannel("general");

      yield* Effect.gen(function* () {
        const scheduler = yield* SchedulerService;
        const transport = yield* DiscordTransport;
        const call = yield* serveHttp();
        const alerts: Array<string> = [];
        let isAlertsDown = false;
        let failedAlerts = 0;
        yield* recoverTurns;
        yield* scheduler.attachExecutor({
          fetchChannel: transport.fetchChannel,
          sendMessage: (channelId, { content }) => {
            if (isAlertsDown) {
              failedAlerts += 1;
              return new DiscordError({
                operation: "sendMessage",
                reason: "request_failed",
                message: "Discord is briefly unreachable",
              });
            }
            return Effect.sync(() => alerts.push(`${channelId} ${content}`));
          },
          execute: () => Effect.succeed("completed" as const),
        });
        const where = `<#${general.id}> · cron \`0 9 * * 1\``;
        const expectAlert = (notice: string) =>
          waitUntil(() => alerts.length > 0).pipe(
            Effect.map(() => expect(alerts.splice(0)).toEqual([`${alertsChannelId} ${notice}`])),
          );

        faux.setResponses([
          callTool({
            action: "add",
            name: "weekly",
            prompt: "Plan the week",
            scheduleKind: "cron",
            cronExpr: "0 9 * * 1",
          }),
          fauxAssistantMessage("scheduled"),
        ]);
        yield* handle(discord.post(general, "schedule weekly planning"));
        yield* expectAlert(`🗓️ Schedule #1 "weekly" created via schedule_job · ${where}`);

        yield* runCommand(general, "schedule pause", { id: "1" });
        yield* expectAlert(`⏸️ Schedule #1 "weekly" paused via /schedule · ${where}`);

        isAlertsDown = true;
        expect(yield* call("PATCH", "/schedules/1", { enabled: true })).toMatchObject({
          status: 200,
          json: { enabled: true },
        });
        yield* waitUntil(() => failedAlerts === 1);
        isAlertsDown = false;

        expect((yield* call("DELETE", "/schedules/1")).status).toBe(200);
        yield* expectAlert(`🗑️ Schedule #1 "weekly" deleted via HTTP · ${where}`);

        const created = yield* call("POST", "/schedules", {
          channelId: general.id,
          name: "again",
          prompt: "Plan the week",
          scheduleKind: "cron",
          cronExpr: "0 9 * * 1",
        });
        expect(created.status).toBe(201);
        yield* call("PATCH", "/schedules/2", { enabled: false });
        yield* call("PATCH", "/schedules/2", { enabled: true });
        yield* waitUntil(() => alerts.length === 3);
        expect(alerts).toEqual([
          `${alertsChannelId} 🗓️ Schedule #2 "again" created via HTTP · ${where}`,
          `${alertsChannelId} ⏸️ Schedule #2 "again" paused via HTTP · ${where}`,
          `${alertsChannelId} ▶️ Schedule #2 "again" resumed via HTTP · ${where}`,
        ]);
      }).pipe(Effect.scoped, Effect.provide(layer));
    });

    await runScoped(program);
  }, 20_000);
});
