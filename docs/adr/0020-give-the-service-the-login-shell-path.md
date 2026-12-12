# 0020. Give the service the login shell PATH

Status: Accepted  
Date: 2026-12-12

## Context

[0016](0016-supervise-the-server-with-a-user-launchagent.md) gave the LaunchAgent a hard-coded `PATH` of Node's bin directory, `~/.local/bin`, Homebrew, and the system directories. Tools installed anywhere else were invisible to shell tools and CLI providers, even though they worked in a terminal.

## Decision

When `install-launchd.sh` renders the plist, it runs `zsh -lic 'echo $PATH'` in an empty environment and writes the result into the plist as `PATH`. The resolved Node bin directory comes first. The installer drops fnm's per-shell `fnm_multishells` directories, which are temporary, and removes duplicates. If the shell prints nothing, the installer warns and uses the old hard-coded `PATH`.

## Consequences

Beansie sees the same tools as a login shell. The service still does not read shell profiles at runtime, so the `PATH` is fixed when the plist is installed. After changing `PATH` in dotfiles, re-run `scripts/beansie setup` to reinstall the agent.
