# 0028. Run scheduled jobs triggerless and log runs to alerts

Status: Accepted  
Date: 2026-12-15

## Context

[0019](0019-post-a-short-trigger-for-scheduled-jobs.md) shortened scheduled job triggers to `⏰ <name>` in the target channel. With [0021](0021-run-turns-on-reactions-and-allow-silent-replies.md) allowing silent `NO_REPLY` turns, routine checks that had nothing to report still left `⏰ <name>` with a `✅` reaction in conversational channels like `#general`, cluttering the chat and triggering unread indicators even when no action was needed.

## Decision

Run scheduled jobs triggerless in the target channel or thread. Never post `⏰ <name>` to the target chat, and when a job produces a non-silent reply, post the answer directly with no trigger header or `replyTo` reference. If the turn ends in `NO_REPLY`, nothing is posted to the target chat.

When `discord.alertsChannelId` is configured, post `⏰ <name> · <#<targetChannelId>>` to the alerts channel instead, and attach the turn's progress and outcome reactions (`👀`, `⚙️`, `✅`, `❌`) to that alerts message. The owner can mute `#alerts` to suppress push notifications while still keeping a chronological log of every scheduled run.

If no alerts channel is configured, or if posting to `#alerts` fails, log a warning and run the job with a generated Discord snowflake as the turn ID and no status reactions so an unavailable alerts channel never blocks a scheduled job. Scheduled turns skip offline catch-up and do not advance the channel's catch-up cursor. On restart recovery, unfinished turns matching `scheduled_jobs.active_message_id` recover from the saved job prompt and target channel directly without fetching a trigger message from the target channel.

## Consequences

Target channels stay quiet unless a scheduled job actually has something to say, while `#alerts` holds the run log and status reactions. The full prompt is still recorded in `message_map` and transcripts so search and Dream see it. Forks can still branch from any assistant reply posted by a scheduled job, though there is no trigger message in the target channel to fork from before the reply.
