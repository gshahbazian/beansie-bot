# 0025. Tell Dream what to leave out

Status: Accepted  
Date: 2026-12-14

## Context

An audit of the first two Dream runs found they kept accurate facts but also saved filler. Short-term memory held a day's injury report after the games were over and a finished lineup swap. Environment memory held the result of a test that asked the bot to print secrets, and the scratchpad location. Projects memory held coding conventions copied from `AGENTS.md`. Dream also kept "switching to sol" as a fact whose meaning was unclear, though it was a model switch that transcripts do not record, and it guessed at a relationship the owner never stated. The prompt from [0012](0012-version-memory-and-consolidate-in-process.md) described each file but never said what is not worth remembering.

## Decision

The Dream instructions say memory is for what the assistant could not easily find out again: the owner's instructions and preferences, hard-won how-tos, and open loops. They list what to leave out: point-in-time status the assistant re-checks anyway, results of finished one-off tasks, tests of the bot, messages that only make sense outside the transcript, unstated guesses about people, and facts readable from the environment or repository. For status, Dream records the lasting lesson rather than the reading.

## Consequences

Memory stays smaller and closer to what the owner would want kept. The rules are guidance to the model, not checks, so filler can still slip through. Existing filler stays until a later run prunes it.
