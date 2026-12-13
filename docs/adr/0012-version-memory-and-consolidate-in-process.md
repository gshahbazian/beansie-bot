# 0012. Version memory and consolidate in process

Status: Accepted, amended by [0024](0024-run-model-only-tasks-on-cli-models.md)  
Date: 2026-12-09

## Context

Conversations need shared context that the owner can inspect and edit. Long-term facts and active notes change at different rates. A consolidation run must preserve concurrent edits and recover if it stops between Git and SQLite writes.

## Decision

Keep the core Markdown files in a local Git repo. Render bounded long- and short-term prompt sections. Write short-term notes immediately and snapshot uncommitted edits before consolidation. Dream reads new Discord records in `message_map` row order and uses a native model without tools. Validate and commit its updates only if memory stayed unchanged, then record the run and cursor together. Trigger Dream with in-process cron at 03:00 local by default, `/dream`, or `POST /dream`.

## Consequences

The owner can inspect and roll back memory in Git. A run can fail on concurrent edits and leave the same rows for a retry. Startup reconciles work left between a Git commit and database finalization. Launchd supervises the server process, so automatic consolidation requires the server to be running at the scheduled time.
