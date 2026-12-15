# 0011. Keep channel and scheduler scope small

Status: Accepted, amended by [0019](0019-post-a-short-trigger-for-scheduled-jobs.md) and [0026](0026-give-each-discord-channel-a-workspace.md)

Date: 2026-12-11

## Context

The initial spec included an audit channel and table, per-project channels with inherited project paths, and a schedule creation slash command. Those features were never built. The scheduler design was also narrowed so ordinary Discord turns could carry the run history.

## Decision

Drop `tool_audit`, `#audit`, per-project channel conventions, and `/schedule add`. Remove the unused `default_project_path` column. Keep one `scheduled_jobs` table with local cron or one-shot jobs. Run each job in a fresh thread or its owning text channel, coalesce missed ticks, and guard against overlap. Create jobs through `schedule_job` or HTTP.

## Consequences

New sessions default to the user's home, and T3 launches need a project or scratch. Scheduled runs and replies appear in Discord. The job row retains its latest outcome. There is no separate audit or scheduler run ledger. Changing a job's timing uses delete and re-create.
