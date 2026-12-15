# 0016. Supervise the server with a user LaunchAgent

Status: Amended by [0018](0018-run-production-from-its-own-checkout.md) and [0020](0020-give-the-service-the-login-shell-path.md). Direct Node launch superseded by [0027](0027-launch-beansie-as-a-signed-macos-app.md).

Date: 2026-12-10

## Context

The Mac mini should restart the service automatically. Browse needs the GUI login session, and shutdown needs to reach the Node process so Effect can release resources.

## Decision

Install `com.beansie-bot.server` as a user LaunchAgent with `RunAtLoad` and `KeepAlive`. Run Node directly with a resolved binary path and an explicit environment.

## Consequences

Launchd supervises the server after GUI login and sends signals directly to Node. The service does not read interactive shell profiles. Startup after a reboot depends on logging in, and changing the Node path requires reinstalling the agent.
