# 0022. Stream Discord replies by block

Status: Accepted  
Date: 2026-12-12

## Context

Replies were edited every 800 ms with whatever text had arrived, so the message grew mid-line, reflowed, and briefly showed unbalanced code fences.

## Decision

Edit the streaming preview only when a block completes: at a blank line, at the start of a fenced code block, or at the end of one. Never show text inside an open fence. Edits stay at least 800 ms apart and are skipped when the completed blocks have not changed. A preview over Discord's limit is cut at a paragraph or fence boundary like a split reply. Typing indicators and status reactions show progress while a block is being written. The final answer is delivered in full at the end of the turn as before.

## Consequences

The preview grows a paragraph or code block at a time. A long single paragraph or code block shows nothing new until it ends. Recovery under [0005](0005-accept-at-least-once-discord-delivery.md) is unchanged: the first reply ID is still recorded when the first preview is sent, which now happens at the first completed block, and a recovered turn edits that reply or sends a new one.
