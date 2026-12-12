# 0013. Catch up on missed messages passively

Status: Accepted  
Date: 2026-12-09

## Context

Messages sent during an outage still matter as context. Treating every missed message as a new command can execute stale instructions. A recovered bot reply can have a newer Discord ID than the missed messages.

## Decision

On the next live message in an existing binding, look back at up to 50 preceding Discord messages. Use a separate user-message cursor and passively write eligible missed messages under stable catch-up request IDs. Suppress live admission of Gateway replay during reconnect.

## Consequences

Caught-up messages are searchable and can serve as fork points. They do not trigger their own replies or tools. A long gap can exceed the history window. A failed fetch or busy session leaves the cursor in place so a later live message can retry.
