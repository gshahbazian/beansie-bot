import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Effect, Option, Result, Schema } from "effect";
import type { Context as ChordContext } from "@earendil-works/chord/context";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";

import { getPrompt } from "../prompts.ts";
import { GatewayDb, ScheduleKind, ThreadMode } from "../storage/gateway-db.ts";
import { owningChannelId, SchedulerService, toJobView } from "./scheduler.ts";

const ACTIONS = ["list", "add", "pause", "resume", "delete", "run"] as const;

const ScheduleJobArgs = Schema.Struct({
  action: Schema.Literals(ACTIONS),
  id: Schema.optional(Schema.Int),
  name: Schema.optional(Schema.String),
  prompt: Schema.optional(Schema.String),
  scheduleKind: Schema.optional(ScheduleKind),
  cronExpr: Schema.optional(Schema.String),
  runAt: Schema.optional(Schema.String),
  threadMode: Schema.optional(ThreadMode),
  modelOverride: Schema.optional(Schema.String),
});

type ScheduleJobArgs = typeof ScheduleJobArgs.Type;

const decodeArgs = Schema.decodeUnknownEffect(ScheduleJobArgs);

const stringProperty = (description: string) => ({ type: "string", description }) as const;

const parameters = {
  type: "object",
  properties: {
    action: { type: "string", enum: ACTIONS, description: "What to do" },
    id: { type: "integer", description: "Schedule ID (pause, resume, delete, run)" },
    name: stringProperty("Short schedule name (add)"),
    prompt: stringProperty("The message to post on each run, up to 2000 characters (add)"),
    scheduleKind: {
      type: "string",
      enum: ["cron", "once"],
      description: "cron repeats on cronExpr; once runs at runAt (add)",
    },
    cronExpr: stringProperty("5-field cron expression in server local time (cron)"),
    runAt: stringProperty("Future ISO 8601 timestamp with timezone (once)"),
    threadMode: {
      type: "string",
      enum: ["new_thread", "channel"],
      description: "new_thread (default) starts a thread per run; channel posts here",
    },
    modelOverride: stringProperty("Model ID for new_thread runs only"),
  },
  required: ["action"],
  additionalProperties: false,
} as const;

const textResult = (text: string, isError = false): ToolExecutionResult => ({
  output: [{ type: "text", text }],
  isError,
});

const toMessage = Effect.mapError(({ message }: { readonly message: string }) => message);

const requireId = (args: ScheduleJobArgs) =>
  args.id === undefined
    ? Effect.fail(`id is required for ${args.action}.`)
    : Effect.succeed(args.id);

export const schedulerExtension = Effect.gen(function* () {
  const db = yield* GatewayDb;
  const scheduler = yield* SchedulerService;
  const runPromise = Effect.runPromiseWith(yield* Effect.context());

  const resolveOwner = Effect.fnUntraced(function* (sessionId: string) {
    const binding = yield* db.findChannelBySession(sessionId).pipe(toMessage);
    if (Option.isNone(binding)) {
      return yield* Effect.fail(
        "schedule_job only works in conversations bound to a Discord channel.",
      );
    }
    const channel = yield* scheduler.fetchChannel(binding.value.discordChannelId).pipe(toMessage);
    const owner = owningChannelId(channel);
    if (Result.isFailure(owner)) {
      return yield* Effect.fail(owner.failure);
    }
    return owner.success;
  });

  const add = Effect.fnUntraced(function* (channelId: string, args: ScheduleJobArgs) {
    const { name, prompt, scheduleKind } = args;
    if (name === undefined || prompt === undefined || scheduleKind === undefined) {
      return yield* Effect.fail("add needs name, prompt, and scheduleKind.");
    }
    const job = yield* scheduler
      .createJob({
        discordChannelId: channelId,
        name,
        prompt,
        scheduleKind,
        cronExpr: args.cronExpr,
        runAt: args.runAt,
        threadMode: args.threadMode,
        modelOverride: args.modelOverride,
      })
      .pipe(toMessage);
    return toJobView(job);
  });

  const perform = Effect.fnUntraced(function* (channelId: string, args: ScheduleJobArgs) {
    switch (args.action) {
      case "list": {
        const jobs = yield* scheduler.listJobs(channelId).pipe(toMessage);
        return { schedules: jobs.map(toJobView) };
      }
      case "add":
        return yield* add(channelId, args);
      case "pause":
      case "resume": {
        const id = yield* requireId(args);
        const job = yield* scheduler
          .setEnabled(id, args.action === "resume", channelId)
          .pipe(toMessage);
        return toJobView(job);
      }
      case "delete": {
        const id = yield* requireId(args);
        yield* scheduler.deleteJob(id, channelId).pipe(toMessage);
        return { deleted: id };
      }
      case "run": {
        const id = yield* requireId(args);
        const job = yield* scheduler.runNowForChannel(channelId, id).pipe(toMessage);
        return { started: toJobView(job) };
      }
    }
  });

  const scheduleJob = defineTool({
    name: "schedule_job",
    description: getPrompt("tools/schedule-job"),
    parameters,
    replay: "unsafe",
    execute: (args, api, context: ChordContext) =>
      runPromise(
        Effect.gen(function* () {
          const decoded = yield* decodeArgs(args).pipe(
            Effect.mapError(() => `Expected { action: ${ACTIONS.join(" | ")}, ... }.`),
          );
          const channelId = yield* resolveOwner(String(api.conversationId));
          return yield* perform(channelId, decoded);
        }).pipe(
          Effect.map((value) => textResult(JSON.stringify(value, null, 2))),
          Effect.catch((error) => Effect.succeed(textResult(error, true))),
        ),
        { signal: context.abortSignal },
      ),
  });

  return defineExtension({ name: "scheduler", tools: [scheduleJob] });
});
