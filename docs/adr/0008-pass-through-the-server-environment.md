# 0008. Pass through the server environment

Status: Accepted  
Date: 2026-12-08

## Context

The earlier design used `inheritEnv: false` and a blocklist to strip bot tokens and provider API keys from child environments. Beansie and its tools run under the same macOS account for one user. Git records the removal in `c0a901b` without a reason.

## Decision

Use the normal inherited environment for local shell tools and CLI providers. CLI invocations can add turn-specific values such as `BEANSIE_MCP_TOKEN`. This supersedes the earlier blocklist design.

## Consequences

Children receive values exported into the server's environment, including credentials when present. The macOS account is the trust boundary. Directory selection and the MCP bearer token do not isolate the process environment.
