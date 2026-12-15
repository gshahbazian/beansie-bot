# 0019. Post a short trigger for scheduled jobs

Status: Superseded by [0028](0028-run-scheduled-jobs-triggerless-and-log-to-alerts.md)  
Date: 2026-12-12

## Context

A scheduled job used to post its full prompt as the Discord trigger message and then answer it. Prompts often run past 1,000 characters of instructions, so every run showed a wall of text before the result.

## Decision

Post only `⏰ <job name>` as the trigger and drop the ⏰ reaction. The turn still runs with the full job prompt as its content, so the model, `message_map`, search, Dream, and forks from the trigger see the real prompt. When turn recovery restarts a turn that never reached pi, it looks up the scheduled job whose `active_message_id` matches the turn's message and uses that job's prompt instead of the fetched marker.

## Consequences

Scheduled runs read as a short marker followed by the answer. The prompt is visible through `/schedule list` or the API, not in the channel. If a job is deleted between sending the trigger and recovery, recovery falls back to the marker text.
