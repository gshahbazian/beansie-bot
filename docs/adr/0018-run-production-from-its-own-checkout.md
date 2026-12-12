# 0018. Run production from its own checkout

Status: Accepted  
Date: 2026-12-12

## Context

[0016](0016-supervise-the-server-with-a-user-launchagent.md) pointed the LaunchAgent at whichever checkout ran the installer, which was the development checkout. Switching branches there changed what production would run after its next restart. Testing a branch meant hand-written `launchctl` commands. A second instance cannot run beside production because both would share one Discord bot token and one data directory.

## Decision

Run production from a dedicated clone of `main` at `~/.beansie-bot`, separate from development checkouts. Keep config and data in their existing locations. Wrap the LaunchAgent in `scripts/beansie`. `deploy` fast-forwards the clone to `origin/main`, installs dependencies, and restarts the service. `try` stops production, runs another checkout in the foreground with the same config, and starts production again when it exits. It shares the real data directory unless the checkout's `gateway.db` migrations or `pi-durable` version differ from production's, in which case the owner chooses a throwaway copy or explicitly shares the data.

## Consequences

Development branches never affect production. Production is offline while a branch runs under `try`, and messages sent then are answered by the branch. When production returns, it catches up on missed messages passively as in [0013](0013-catch-up-on-missed-messages-passively.md). A branch run against a copied data directory keeps its conversations in the copy, which is deleted when `try` exits. `deploy` refuses to overwrite uncommitted changes in the production clone.
