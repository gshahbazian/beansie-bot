Manage scheduled prompts for the Discord channel this conversation belongs to. Each schedule posts its prompt verbatim on a timer and you answer it like any other message. Actions:

- `list`: show this channel's schedules with their IDs, timing, next run, and last status.
- `add`: create a schedule. Pass a short `name`, the complete `prompt` to post (up to 2000 characters, written as the request you want answered at run time), and `scheduleKind`:
  - `cron` with `cronExpr`: a standard 5-field cron expression (minute hour day-of-month month day-of-week) in the server's local time, such as `0 9 * * 1-5` for 9am on weekdays.
  - `once` with `runAt`: a future ISO 8601 timestamp with a timezone, such as `2026-12-24T09:00:00Z`.
  - `threadMode` is `new_thread` (default: each run starts a fresh public thread) or `channel` (each run posts in the channel and continues its conversation). `modelOverride` picks a model for `new_thread` runs only.
- `pause` / `resume` / `delete` / `run`: act on the schedule with the given `id`. `run` starts it right away without changing its timing.

Schedules cannot be managed from private threads. Confirm the timing with the user before adding a schedule when their request is ambiguous.
