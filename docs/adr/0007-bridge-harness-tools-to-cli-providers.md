# 0007. Bridge harness tools to CLI providers

Status: Accepted, amended by [0017](0017-run-antigravity-over-acp.md)  
Date: 2026-12-10

## Context

The CLI providers are the main way the owner runs beansie, and native models must keep working too. Claude and Codex run their own tool loops, so they never return tool calls to `pi-durable`. They need access to beansie's memory, scheduler, T3, and Browse tools. The installed Agy version rejected `mcpServers` in `--settings` and had no per-session MCP injection flag.

## Decision

Expose shared tool handlers over stateless loopback `POST /mcp`. Inject the endpoint and a per-turn bearer token into tool-enabled Claude and Codex invocations. Keep the token in `BEANSIE_MCP_TOKEN` and revoke it at turn teardown. Cancel in-flight calls on turn teardown or MCP cancellation. Block turn retries after an unsafe bridge call. Defer the bridge for `cli-agy`.

## Consequences

Claude and Codex keep their own coding tools and user MCP config while using the same beansie handlers as native models. Bounded bridge call records travel with the answer or become pending notes when the turn fails or stops. The guard covers retries within the process. It cannot guarantee exactly-once effects across a restart.
