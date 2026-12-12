# AGENTS.md

Guidance for coding agents working in `beansie-bot`.

## Toolchain & Commands

- **Node:** `26.14.0` (`.node-version`)
- **Package Manager:** `pnpm@12.26.0`
- **Verification:** Run `pnpm check` before finishing any change (`fmt:check`, `lint`, `typecheck`, `test`).
- Auto-fix formatting and lint issues with `pnpm fmt` and `pnpm lint:fix`.

## Git workflow

- This project does not use pull requests. Never open one or offer to.
- Land work directly on `main`: rebase any feature branch onto `main`, fast-forward `main`, and push `main`. Commit or push only when asked.
- Production runs from a separate clone at `~/.beansie-bot`. After pushing, `scripts/beansie deploy` updates and restarts it, but only when asked. Use `scripts/beansie try` to run a branch in place of production.

## Architecture decisions

Read [the overview](docs/overview.md) and [the ADRs](docs/adr/) before changing architecture. Write a new ADR for each new feature. If a change reverses an ADR, write a new ADR and mark the old one superseded by it. Delete any temporary plan doc once the feature lands.

## Coding & Architecture Conventions

- **Effect 4.2 idioms:**
  - Model subsystems as Effect services composed via `Layer` / `Layer.scoped` so startup and shutdown (`SIGINT`/`SIGTERM`) clean up fibers, sockets, DB connections, and subprocesses cleanly.
  - Use `effect/http`, `effect/http-api`, `effect/sql`, `effect/schema`, and `effect/process` (Effect 4 consolidated exports). Effect 4 `Config` constructors are PascalCase (`Config.String`, `Config.Port`).
  - Use typed tagged errors (`Schema.TaggedError` / `Data.TaggedError`) and Effect `Match` / `Effect.catchTag`.
  - All 5 vendored `anti-slop-effect` rules are enforced as errors on Effect sub-packages via `effectPackageGlobs` in `oxlint.config.ts`. Add any new Effect sub-package glob there.
- **Linting & formatting:**
  - Strict `oxlint --type-aware --deny-warnings` extending `@cloudflare/oxlint-config` (backed by `tsrs`) and formatted with `oxfmt`.
  - Keep strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`) clean without escape hatches.
- **Style & testing:**
  - Never write prose or JSDoc comments in TypeScript code (enforced by `beansie/no-comments`; only `oxlint` suppression directives are allowed).
  - Always use straight quotes (`'` and `"`).
  - Prefer early returns and clear control flow over nested `if`/`else` chains or dense ternaries.
  - Follow the `beansie-tests` skill for test rules.
  - Keep changes small, well-tested, and focused on the requested scope.
