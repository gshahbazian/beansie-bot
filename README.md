# `beansie-bot`

Local macOS personal AI agent running as an Effect HTTP server with a private Discord interface, `@earendil-works/pi-durable` conversation forking, Git-versioned short-term/long-term Markdown memory with nightly dream consolidation, per-channel scheduled jobs, OpenCode Browse automation, and T3 Code delegation.

## Quick Start

Requires Node `26.14.0` (pinned in `.node-version`) and `pnpm@12.26.0`.

```bash
fnm use
pnpm install
pnpm dev
```

The server listens on `http://127.0.0.1:4242` by default (`HOST` and `PORT` env vars override). Check health with:

```bash
curl http://127.0.0.1:4242/health
```

## Scripts

```bash
pnpm dev        # Run @beansie/server in watch mode
pnpm start      # Run @beansie/server
pnpm check      # Run fmt:check, lint, typecheck, and test
pnpm fmt        # Format with oxfmt
pnpm lint       # Type-aware oxlint (--deny-warnings)
pnpm typecheck  # TypeScript check across all workspace packages
pnpm test       # Run all workspace tests
```
