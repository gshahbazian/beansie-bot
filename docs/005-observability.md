# `beansie-bot` - Observability Plan

Two questions to answer: **is something wrong?** and **what went wrong?** Alerts answer the first. Logs and traces answer the second.

## Rollout

| Step | When            | What                                                       |
| ---- | --------------- | ---------------------------------------------------------- |
| 1    | Phase 1, Part 3 | Log files, tagged with message and session IDs             |
| 2    | Phase 1, Part 4 | Real `/health`, `#alerts` connection notices, OTel export  |
| 3    | Phase 2         | Alert when the dream job fails or stops running            |
| 4    | Phase 4         | Outside ping, once `launchd` keeps the server running 24/7 |

## 1. Log Files

- Write JSON logs (`Logger.formatJson`) to `<dataDir>/logs/YYYY-MM-DD.jsonl`, alongside the normal console output. Start a new file each UTC day, matching `transcripts/`, and delete files older than 14 days.
- Wrap each Discord turn in `Effect.annotateLogs` with `discordMessageId`, `discordChannelId`, and `sessionId`, so one message ID finds every log line for that turn.
- Log every turn's start and outcome with its model and duration, not only failures.
- The files live on the same machine as beansie's `bash` tool, so you can ask it "why did that fail?" and it can read them.

## 2. `#alerts`

Add an optional `discord.alertsChannelId` to the config. Without it, alerts are only logged. Post through `DiscordService.sendChannelMessage`:

- **Started:** the server came up, how long it was down, and how many unfinished turns it is recovering.
- **Reconnected:** the Discord connection came back, and how long it was gone. Skip drops under 60 seconds, since Discord routinely asks clients to reconnect.
- **Dream job (Phase 2):** a run failed, or the last successful run is more than 36 hours old.

Down notices arrive when the connection returns, because beansie cannot rely on Discord while it is disconnected. To measure downtime across restarts, save a last-connected timestamp to `<dataDir>/last-connected` every minute while the connection is ready.

A failed turn already gets `❌` and an error in its own channel, so it does not also go to `#alerts`.

## 3. Outside Ping

Beansie cannot report its own death. Add an optional `heartbeatUrl` to the config and request it every 5 minutes, **only while Discord is ready**. An outside uptime service then notifies you when the pings stop, which covers a crash, a power cut, lost internet, and a stuck Discord connection.

The request carries no data. Send the service's notifications somewhere other than beansie, such as email or a phone push.

## 4. `/health`

Replace the hardcoded `ok` with the real state: uptime, `DiscordService.getHealth()`, a `SELECT 1` on `gateway.db`, and the number of unfinished turns. Return `503` when the database fails, or when Discord is configured but not ready.

## 5. OTel Traces

- Most database, transcript, and agent functions already create spans through `Effect.fn`. Nothing exports them yet.
- Add `Otlp.layerFromConfig` from `effect/observability`. It needs no new dependency and stays off until the standard variables are set, for example `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` and `OTEL_TRACES_EXPORTER=otlp`.
- Add one root span per Discord turn with the same IDs as the logs, plus spans for each model call, tool call, and Discord send or edit. Record model, token counts, duration, and outcome.
- **Destination is undecided on purpose:** traces will go to either a service running on the Mac mini or an external provider added later. Use only standard OTLP over HTTP, with no vendor SDK, so choosing or switching is a config change: the endpoint, plus `OTEL_EXPORTER_OTLP_HEADERS` for a provider's API key.
- Treat that header as a secret. Add `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_TRACES_HEADERS`, `OTEL_EXPORTER_OTLP_LOGS_HEADERS`, and `OTEL_EXPORTER_OTLP_METRICS_HEADERS` to `SECRET_ENV_NAMES` in `host-env.ts` so they are stripped from the environment given to `bash` and the CLIs.
- An unreachable destination must never slow down or fail a turn.

## Privacy

Logs and traces hold IDs, names, timings, and outcomes. They never hold message text, prompts, tool arguments, tool output, or secrets. Trim provider error messages before logging them, since they can echo the prompt. To see what was said, look up the message ID in `message_map` or the transcripts.
