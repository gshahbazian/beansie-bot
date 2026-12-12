# 0023. Post schedule changes as alerts

Status: Accepted  
Date: 2026-12-12

## Context

Scheduled jobs can be created, paused, resumed, and deleted by a model through `schedule_job`, by the owner through `/schedule`, or over the local HTTP API. A model can change a schedule in the middle of an unrelated turn, so the owner could miss the change. [0009](0009-observe-locally-and-ping-externally.md) limited alerts to startup, reconnect, and Dream notices.

## Decision

Post a one-line notice to the alerts channel when a job is created, paused, resumed, or deleted. The notice shows the job's ID and name, the change, its source (`schedule_job`, `/schedule`, or `HTTP`), the owning channel as a mention, and the cron expression or one-shot run time in local time. `SchedulerService` posts it after the database change succeeds, because every surface goes through that service. Callers pass the source. Pausing a paused job or resuming an enabled job posts nothing.

The notice is posted in the background through the attached executor's Discord sender and the shared `postAlert` helper. A failed post logs a warning and never fails the change. Without an alerts channel, or before Discord is ready, the notice only goes to the log.

## Consequences

Every schedule change leaves a visible record in `#alerts`. Changing a schedule does not wait on Discord. A notice can be lost if Discord rejects it or the process stops before it is sent.
