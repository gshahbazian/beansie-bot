import { ChannelType, SnowflakeUtil } from "discord.js";
import { Context, DateTime, Effect, Layer, Option } from "effect";

import { AppConfig } from "../config.ts";
import { errorForLog } from "../logging.ts";
import { formatThreadName } from "./format.ts";
import { DiscordRouter } from "./router.ts";
import { ChannelSessions } from "./sessions.ts";
import { DiscordError, DiscordTransport } from "./transport.ts";
import type { DbError, ScheduledJob } from "../storage/gateway-db.ts";
import type { SchedulerExecutor } from "../watchers/scheduler.ts";
import type { DiscordChannel } from "./transport.ts";

const SCHEDULED_REACTION = "⏰";

const DAY_FORMAT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

export const scheduledTrigger = (name: string) => `${SCHEDULED_REACTION} ${name}`;

export const scheduledAlertTrigger = (name: string, targetChannelId: string) =>
  `${scheduledTrigger(name)} · <#${targetChannelId}>`;

export const scheduledThreadName = (name: string, at: DateTime.Utc) =>
  formatThreadName(`${scheduledTrigger(name)} - ${DAY_FORMAT.format(DateTime.toDate(at))}`);

const makeScheduledExecutor = Effect.gen(function* () {
  const { discord } = yield* AppConfig;
  const transport = yield* DiscordTransport;
  const sessions = yield* ChannelSessions;
  const router = yield* DiscordRouter;

  const openThread = Effect.fnUntraced(function* (channel: DiscordChannel, job: ScheduledJob) {
    const name = scheduledThreadName(job.name, yield* DateTime.now);
    const prepared = yield* sessions.prepareFresh({ name, parent: channel }, job.modelOverride);
    const thread = yield* transport.createThread(channel.id, { name });
    yield* sessions.bindFresh(thread, prepared, "scheduled");
    return thread;
  });

  const postAlertTrigger = (name: string, targetChannelId: string) => {
    const { alertsChannelId } = discord;
    if (alertsChannelId === undefined) {
      return Effect.succeedNone;
    }
    return transport
      .sendMessage(alertsChannelId, { content: scheduledAlertTrigger(name, targetChannelId) })
      .pipe(
        Effect.map((sent) => Option.some({ ...sent, alertsChannelId })),
        Effect.catch((error) =>
          Effect.logWarning(
            "Could not post scheduled run trigger to the alerts channel",
            errorForLog(error),
          ).pipe(Effect.as(Option.none())),
        ),
      );
  };

  const resolveTarget = (channel: DiscordChannel, job: ScheduledJob) => {
    if (job.threadMode === "new_thread") {
      return openThread(channel, job);
    }
    return Effect.succeed(channel);
  };

  const execute = Effect.fnUntraced(function* (
    job: ScheduledJob,
    onTriggerSent: (messageId: string) => Effect.Effect<void, DbError>,
  ) {
    const channel = yield* transport.fetchChannel(job.discordChannelId);
    if (channel.type !== ChannelType.GuildText) {
      return yield* new DiscordError({
        operation: "scheduledRun",
        reason: "unavailable",
        message: `Channel ${channel.id} is not a text channel`,
      });
    }
    const target = yield* resolveTarget(channel, job);
    const alertTrigger = yield* postAlertTrigger(job.name, target.id);
    const now = yield* DateTime.now;
    const trigger = Option.match(alertTrigger, {
      onNone: () => ({
        id: String(SnowflakeUtil.generate()),
        createdTimestamp: DateTime.toEpochMillis(now),
        statusTarget: null,
      }),
      onSome: (sent) => ({
        id: sent.id,
        createdTimestamp: sent.createdTimestamp,
        statusTarget: { channelId: sent.alertsChannelId, messageId: sent.id },
      }),
    });
    yield* onTriggerSent(trigger.id);
    return yield* router.runTurnWithOutcome(
      {
        id: trigger.id,
        channel: target,
        content: job.prompt,
        createdTimestamp: trigger.createdTimestamp,
        attachments: [],
      },
      { replyTo: null, statusTarget: trigger.statusTarget, catchUp: false },
    );
  });

  return {
    fetchChannel: transport.fetchChannel,
    sendMessage: transport.sendMessage,
    execute,
  } satisfies SchedulerExecutor;
});

export class ScheduledExecutor extends Context.Service<ScheduledExecutor, SchedulerExecutor>()(
  "@beansie/server/discord/ScheduledExecutor",
) {
  static readonly layer = Layer.effect(ScheduledExecutor, makeScheduledExecutor);
}
