# 0002. Keep conversation state in pi-durable

Status: Accepted  
Date: 2026-12-08

## Context

Live turns, CLI providers, and forks need a common conversation history that survives restarts. Discord message IDs and full-text search are application concerns.

## Decision

Make `pi-durable.db` the source of truth for conversation entries, lineage, submissions, and checkpoints. Keep Discord bindings and `message_map` in `gateway.db`, with an FTS5 index for cross-channel search. Mirror recorded Discord messages in append-only daily JSONL files.

## Consequences

Provider changes and forks use the same durable history. The Discord index and JSONL mirror are separate writes. The recorder appends JSONL before updating the index, and transcript reads deduplicate repeat records by Discord message ID.
