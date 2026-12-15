# 0026. Give each Discord channel a persistent workspace

Status: Accepted

Date: 2026-12-14

## Context

Discord conversations have a durable history, but their tools start in the macOS user's home directory. A job in `#weather` that collects observations every morning needs a predictable place for its script and data. Tomorrow's run should find both even if it starts in a fresh thread. The owner should be able to open the same folder in Finder.

## Decision

Give each Discord text channel a directory under `dataDir/channels/` on first use. With the default data directory, `#weather` gets `~/.local/share/beansie-bot/channels/weather/`. Record the directory against the Discord channel ID. Normalize the channel name to a single lowercase path component. If that name is taken, append the channel ID. Use `channel-<id>` when pending work or a local HTTP prompt first needs a directory without a Discord connection. Keep the path stable across channel renames and leave the files in place when a channel is deleted.

Use the workspace as the default working directory for shell commands, relative file paths and CLI providers. Show it in `/status`. Apply it to existing Discord sessions on their next turn and to new sessions. Validate pending work before resuming it at startup. If the workspace is unavailable, report the error. A missing directory may contain state the owner needs to restore, so require an explicit restore or recreation before proceeding.

Threads, forks and scheduled jobs share the owning text channel's workspace. A thread can use `threads/<thread-id>/` for scratch files as needed. Leave the rest of the layout up to the channel. Neither `/new` nor a restart clears the directory.

Have beansie maintain a short `README.md` as the workspace grows. Describe what's here, how to run recurring tasks and any local conventions. Include the first 4 KiB when a session starts, if the file exists. Keep shared memory and Dream separate from channel files.

This amends the home directory default in [0011](0011-keep-channel-and-scheduler-scope-small.md) for Discord sessions. Standalone HTTP sessions keep their current default. T3 launches still require an explicit project or scratch target.

## Consequences

A fork branches conversation history but sees the files as they are now, even when it starts from an old message. Concurrent threads and jobs can overwrite each other's work. Use separate scratch paths for experiments and coordinate writes to shared state.

The working directory organizes files without restricting access. Tools retain the macOS user's permissions. Existing files in the home directory stay where they are. Scheduled prompts and scripts that rely on home-relative paths may need updating before the switch.
