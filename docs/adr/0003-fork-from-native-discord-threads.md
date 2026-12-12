# 0003. Fork from native Discord threads

Status: Accepted  
Date: 2026-12-08

## Context

The owner needs to branch an older conversation from Discord's normal thread action. The source channel may already have advanced, changed models, or started a new session.

## Decision

For an unbound public thread under a text channel, look up its thread ID directly in `message_map`. Discord gives a message-anchored thread the starter's ID. Verify the mapped parent channel and fork `pi-durable` at the stored session and entry. Keep the checkpoint model as the fork's override.

## Consequences

The lookup needs no starter-message fetch and works from an older recorded reply after `/new`. All recorded chunks of a split reply point to the same entry. A known unfinished starter asks the user to try again once it finishes. An unmapped starter otherwise leads to a fresh session.
