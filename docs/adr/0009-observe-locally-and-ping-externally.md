# 0009. Observe locally and ping externally

Status: Accepted, amended by [0023](0023-post-schedule-changes-as-alerts.md)  
Date: 2026-12-10

## Context

The owner needs to diagnose a particular turn and be alerted when the Mac, server, or Discord connection stops working. A disconnected bot cannot report its own outage in Discord.

## Decision

Keep daily JSONL logs and post startup, reconnect, and Dream notices to the configured alerts channel. Optionally ping an external heartbeat service every five minutes while Discord is ready. Use standard OTLP over HTTP for optional export. Leave the destination open to a local collector or an external provider.

## Consequences

Turn IDs make local logs searchable. Discord notices arrive when the gateway is available. The external monitor supplies outage notifications when pings stop. Local logs can contain shortened, redacted provider error text. OTLP export strips sensitive error details and fields.
