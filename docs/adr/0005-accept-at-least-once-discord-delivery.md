# 0005. Accept at-least-once Discord delivery

Status: Accepted  
Date: 2026-12-08

## Context

Submitting to the harness and sending to Discord cross different durability boundaries. Discord can accept a reply just before the process crashes, leaving beansie without its ID.

## Decision

Record admission and completion in `discord_turns`, along with the session ID and first reply ID. On startup, recover unfinished turns with the original Discord message ID as `requestId`. Reattach to a durable submission if it exists and edit the first reply when its ID is available. Track delivery at the turn level.

## Consequences

The same request can resume without admitting a duplicate conversation input. Discord can show duplicate replies after a crash before recording the first ID or during delivery of a split reply. The single-user bot accepts that cost to avoid per-chunk delivery state.
