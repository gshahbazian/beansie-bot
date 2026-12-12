# 0006. Delegate through T3 Code MCP

Status: Accepted  
Date: 2026-12-09

## Context

Beansie needs to discover registered projects before it launches work. The `t3` CLI cannot list projects. A background watcher and one-to-one Discord thread binding would duplicate work already handled in T3 Code.

## Decision

Use T3 Code's Streamable HTTP MCP server for project discovery, launches, and on-demand read, send, and interrupt. Return the link and thread ID and leave ongoing supervision in T3 Code. A launch takes an explicit project or scratch target. `/t3 start` saves the launch context as a conversation note.

## Consequences

Project autocomplete can use real IDs, names, and paths. Discord receives no automatic progress updates or approvals. On-demand actions need the MCP endpoint to be reachable. If a launch times out, its outcome may be unknown.
