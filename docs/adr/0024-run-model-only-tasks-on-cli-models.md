# 0024. Run model-only tasks on CLI models

Status: Accepted  
Date: 2026-12-13

## Context

[0004](0004-run-local-clis-as-pi-ai-providers.md) and [0012](0012-version-memory-and-consolidate-in-process.md) kept Dream, CLI conversation compaction, and `/summarize` on native models. The owner runs only CLI models through subscription logins and has no native API credentials. Dream failed every night, and compaction and fork summaries always declined. `completeText` also dropped the provider's error, so Dream reported only that the model gave no usable answer.

## Decision

Let model-only tasks run on CLI models. `completeText` authorizes a CLI request itself when the request has no tools, without a Discord turn grant. The CLI then runs with its existing tools-disabled flags: Claude gets `--tools "" --strict-mcp-config`, Codex gets `-s read-only`, and Agy runs `acp --sandbox` and rejects permission requests. None of them gets the beansie MCP bridge. Requests with tools still need a turn grant.

Dream accepts any `models.dream`, including a CLI model. Compaction tries the session's model and the configured default and Dream models, and `/summarize` tries the configured default and Dream models, native models first, then CLI models. A tool-less CLI run that fails is an error even if the CLI reported tool use, and only the text after its last tool use counts as the answer. `completeText` throws the provider's error message when the model does not stop normally. Dream puts that message in its alert, and compaction and `/summarize` log it and try the next model. The default Dream model stays `anthropic/claude-opus-5-5`.

## Consequences

Dream, compaction, and fork summaries work with a CLI-only configuration. A CLI model-only task starts a full CLI process with the owner's login. Codex can still read files in its read-only sandbox, and model-only runs still load the owner's own CLI configuration, such as Claude hooks and Codex MCP servers. Agy is only used here if it is configured as the default or Dream model, or is the model of a session being compacted. Failures name their real cause.
