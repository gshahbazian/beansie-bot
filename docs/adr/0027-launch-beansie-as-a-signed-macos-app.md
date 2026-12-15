# 0027. Launch Beansie as a signed macOS app

Status: Accepted

Date: 2026-12-14

## Context

The LaunchAgent in [0016](0016-supervise-the-server-with-a-user-launchagent.md) runs the shared Node executable directly. Reading the local Messages database requires Full Disk Access. Granting it to the shared interpreter would also give unrelated Node programs access.

## Decision

Supersede the direct Node launch in 0016. Keep the user LaunchAgent, GUI login, KeepAlive, logs and environment. Launch the native executable in `~/Applications/Beansie.app` and associate the job with its bundle identifier, `com.beansie-bot.server`. The Swift launcher stays alive as Node's parent so macOS can attribute access to Beansie. It starts the server in the same process group, forwards SIGTERM and SIGINT, and reports the child's exit status.

Sign the app with a persistent code-signing identity. Bind the production checkout and Node path into the signed bundle. Accept no command arguments and remove `NODE_OPTIONS` and `NODE_PATH` before spawning Node. Setup verifies the signature and checks that a replacement satisfies the installed app's designated requirement. Routine deployments only update the production checkout and restart the job.

## Consequences

The owner grants Full Disk Access to Beansie in System Settings and verifies access from a production turn. macOS controls attribution and can require another approval after a signing change. The grant is broad. Treat the production checkout, dependencies, shell commands, CLI providers and local clients able to start tool-enabled turns as trusted. Keep `scripts/beansie try` under the calling terminal's permissions.

Setup requires the Swift compiler and access to the signing key. Run setup again after changing the launcher, production path or Node installation. Removing the LaunchAgent leaves the signed app and the owner's privacy settings in place.
