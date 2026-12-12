# 0015. Drive the logged-in browser through Browse

Status: Accepted  
Date: 2026-12-10

## Context

Browser work needs the owner's real browser session. Browse already handles login and other manual steps through a browser handoff. Starting it for every server boot would add a dependency to unrelated turns.

## Decision

Connect lazily to OpenCode Browse over MCP stdio and serialize calls to the browser. Use Browse's own handoff UI. Save full-resolution screenshots to artifacts and attach fitted Browse images to Discord replies when possible.

## Consequences

Browser setup and handoffs happen in the logged-in browser. A failed Browse process can be recreated on the next call. Browse health is informational and Discord can still deliver the text if image upload fails.
