---
name: beansie-tests
description: Use whenever writing, updating, or reviewing tests in this repository, or before committing changes that include tests.
---

# Tests

Writing temporary tests or scripts to verify your work during development is encouraged, but treat them as **scratch work by default** - not permanent additions to the codebase. Only high-signal "golden" tests belong in git.

## The Pre-Commit Audit

Before committing, review every new or modified test in your diff and delete any test that does not earn its ongoing maintenance cost.

### Keep (Golden Tests)

Keep a test only if it proves **core behavior**, a **critical invariant**, or a **real regression** that existing tests do not already cover:

- **Durability & recovery:** SQLite migrations, FTS5 search, crash-safe persistence, and `pi-durable` session/checkpoint resume.
- **Core workflows:** Discord channel routing, message-level thread forking lineage, per-channel scheduled job overlap and missed-tick coalescing, nightly dream validation + atomic git commit, T3 MCP delegation, and core HTTP API contracts.
- **Security & isolation boundaries:** `ALLOWED_USER_IDS` gating, loopback HTTP guards, and turn-scoped MCP authentication.
- **Real regressions:** A bug that actually happened in normal use and needs a permanent guardrail.

### Delete (Scratch Tests)

Remove these before committing:

- One-off development checks you wrote to build confidence while iterating.
- Tests that assert implementation details, internal helper plumbing, trivial wiring, or mock call counts.
- Matrices of minor variations or redundant permutations.
- Contrived or rare edge cases whose test adds noise without protecting real usage.
- Any test kept solely because it already passes or because a review loop suggested extra edge-case coverage.

## Writing Golden Tests

- **Prefer one focused test covering the main path** over a matrix of variations. If existing tests already exercise the behavior, add no new test.
- **Test real behavior at boundaries:** Use real in-memory SQLite, temp directories, `HttpRouter.toWebHandler`, and `@earendil-works/pi-durable/testing`. Mock only external boundaries (Discord Gateway, LLM APIs, external CLIs/MCP) via Effect `Layer`s.
- **Verify after pruning:** Delete scratch tests first, then run `pnpm check` to confirm the lean golden suite passes cleanly.
