# 0017. Run Antigravity over ACP

Status: Accepted  
Date: 2026-12-12

## Context

[0007](0007-bridge-harness-tools-to-cli-providers.md) deferred the beansie MCP bridge for `cli-agy` because `agy -p --settings` rejects `mcpServers`. That is still true in Agy 1.5.30. Agy's Agent Client Protocol server, `agy acp`, accepts client-supplied HTTP MCP servers with headers in `session/new`. Redirecting `HOME` or the workspace config loses the Agy login or never reaches the server.

## Decision

Run each `cli-agy` turn as a fresh `agy acp` process. Speak newline-delimited JSON-RPC over stdin and stdout and keep stdin open until the prompt result arrives. Send `initialize`, `session/new` with the turn's `beansie` HTTP server and bearer header, `auto` mode for tool-enabled turns, the model and thought-level config options, and one `session/prompt` that carries the system block and replayed conversation as in [0004](0004-run-local-clis-as-pi-ai-providers.md). Start tool-enabled turns with `--dangerously-skip-permissions` and other turns with `--sandbox`. Answer any permission request with allow-once on tool-enabled turns and reject-once otherwise. Map message, thought, tool, and usage updates onto the shared CLI events. Record each ACP session ID in `agy-sessions.log` in the data directory.

## Consequences

Agy turns use the same beansie tools and turn-scoped tokens as Claude and Codex. Agy 1.5.30 is the minimum tested version because earlier ACP builds could resume unrelated conversations and ignored saved permission rules. Agy saves each session, including the bearer header, under `~/.gemini/antigravity-cli`. The token is revoked when the turn ends, so the saved copy is accepted. `scripts/clean-cruft.sh` deletes recorded sessions after an hour. Agy reports some failures, such as quota warnings, as ordinary reply text, so beansie cannot treat them as retryable errors. Cancelling still tears down the process instead of sending `session/cancel`.
