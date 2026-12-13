# 0004. Run local CLIs as pi-ai providers

Status: Accepted, amended by [0017](0017-run-antigravity-over-acp.md) and [0024](0024-run-model-only-tasks-on-cli-models.md)  
Date: 2026-12-08

## Context

The owner wants to use local CLI logins and tools alongside native models. Keeping a second conversation in each CLI would complicate switching models and forking.

## Decision

Register `cli-claude`, `cli-codex`, and `cli-agy` as `pi-ai` providers. Start a fresh process per turn and replay the system prompt and durable conversation. Claude disables session persistence and Codex uses ephemeral mode. Agy can write local session files, which beansie never resumes. Use native models for model-only tasks such as Dream and CLI conversation compaction.

## Consequences

Model switches and forks keep their context in `pi-durable`. Each invocation must reconstruct the context, and each CLI needs its own adapter for arguments, images, and streaming events.
