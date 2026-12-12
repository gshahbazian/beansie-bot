<p align="center">
  <img src="assets/logo.svg" alt="beansie-bot logo" width="140" />
</p>

<h1 align="center">beansie-bot</h1>

<p align="center">
  Local macOS personal AI agent running as an Effect HTTP server with a private Discord interface, <code>pi-durable</code> conversation forking, Git-versioned memory with nightly dream consolidation, per-channel scheduled jobs, OpenCode Browse automation, and T3 Code delegation.
</p>

---

## Quick Start

Requires Node `26.14.0` (pinned in `.node-version`) and `pnpm@12.26.0`.

```bash
fnm use
pnpm install
pnpm dev
```

The server listens on `http://127.0.0.1:4242` by default. To change settings, copy `config.example.yaml` to `~/.config/beansie-bot/config.yaml` (or point `CONFIG_PATH` at another file); environment variables such as `HOST` and `PORT` override the file. Check health with:

```bash
curl http://127.0.0.1:4242/health
```

## Documentation

- [System overview](docs/overview.md)
- [Architecture decisions](docs/adr/)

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
