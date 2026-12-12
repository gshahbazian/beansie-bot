# 0001. Use the Discord Gateway

Status: Accepted  
Date: 2026-12-08

## Context

iMessage was the original idea. The earliest checked-in spec (`d980e49`) already chose Discord, so Git does not record why iMessage was dropped. The spec calls for phone and desktop access, separate conversations, and message-level branching.

## Decision

Use a private Discord guild as the chat interface. Connect over the outbound Gateway WebSocket with `discord.js` and use Discord's HTTPS API for replies. Scope chat and guild commands to the configured guild and user allowlist.

## Consequences

Discord channels, threads, and slash commands provide the conversation UI. The Mac needs an outbound connection to Discord. It does not need a public webhook listener.
