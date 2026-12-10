import { ChannelType } from "discord.js";
import { Context, DateTime, Effect, Layer } from "effect";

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

export const scheduledThreadName = (name: string, at: DateTime.Utc) =>
  formatThreadName(`${SCHEDULED_REACTION} ${name} - ${DAY_FORMAT.format(DateTime.toDate(at))}`);

const makeScheduledExecutor = Effect.gen(function* () {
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
    const target = job.threadMode === "new_thread" ? yield* openThread(channel, job) : channel;
    const sent = yield* transport.sendMessage(target.id, { content: job.prompt });
    yield* onTriggerSent(sent.id);
    if (job.threadMode === "channel") {
      yield* transport
        .addReaction(target.id, sent.id, SCHEDULED_REACTION)
        .pipe(Effect.catch((error) => Effect.logDebug("Could not react", errorForLog(error))));
    }
    return yield* router.runTurnWithOutcome({
      ...sent,
      channel: target,
      content: job.prompt,
      attachments: [],
    });
  });

  return { fetchChannel: transport.fetchChannel, execute } satisfies SchedulerExecutor;
});

export class ScheduledExecutor extends Context.Service<ScheduledExecutor, SchedulerExecutor>()(
  "@beansie/server/discord/ScheduledExecutor",
) {
  static readonly layer = Layer.effect(ScheduledExecutor, makeScheduledExecutor);
}
