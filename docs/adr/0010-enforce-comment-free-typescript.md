# 0010. Enforce comment-free TypeScript

Status: Accepted  
Date: 2026-12-08

## Context

The owner already follows a no-comments rule in another project and asked to carry it over. Agent-written code tends to collect explanatory comments that restate the code or go stale. A policy in `AGENTS.md` alone is easy to miss, so `2573fb6` also enforces it in lint.

## Decision

Use the `beansie/no-comments` Oxlint rule to reject prose and JSDoc in TypeScript. Allow Oxlint suppression directives.

## Consequences

Use readable names and structure to explain local behavior. Keep durable architectural reasoning in the ADRs. The lint rule applies even to prose on a single line.
