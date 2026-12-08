# `beansie-bot` - `pi-durable` & CLI Provider Design (Part 2 Blueprint)

> Verified directly against the installed `@earendil-works/pi-durable@1.8.0` and `@earendil-works/pi-ai@1.8.0` type definitions and the local `claude`, `codex`, and `agy` CLIs on this Mac mini.

---

## 1. Verified `@earendil-works/pi-durable@1.8.0` API Surface

### Opening the Harness

```ts
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";

const storage = await openNodeSqliteStorage(piDurableDbPath);
const registry = createRegistry();
registry.install(createCodingTools()); // registers read, write, edit, bash

const harness = await Harness.open(
  storage,
  {
    models: () => models, // hot-swappable without reopening the Harness
    registry,
    env: (target) =>
      new NodeExecutionEnv({
        cwd: resolveConversationCwd(target.conversationId),
        shellEnv: buildSanitizedShellEnv(), // strips DISCORD_BOT_TOKEN & API keys
      }),
    onReport: (report) => logHarnessReport(report),
  },
  context,
);
```

Key verified capabilities:

- **`NodeExecutionEnv`** natively accepts `{ cwd, shellPath, shellEnv }`, giving us per-channel working directories and stripped-secret child shell environments out of the box.
- **`HarnessOptions.models`** accepts `Models | (() => Models)` so providers and credentials can be updated live without restarting the harness.
- **`Harness.createConversation({ ownership, agent }, context)`** creates durable root conversations for Discord channels, fresh threads, or scheduled jobs.
- **`Conversation.configure({ model: { provider, id }, thinkingLevel }, context)`** switches provider/model/thinking level mid-conversation in a single durable commit (backs `/model`).
- **`Conversation.submit(submission, context)`** durably admits user input and starts or queues a run.
- **`Conversation.fork(at: EntryId, options, context)`** creates a brand-new durable `Conversation` branched at that exact `EntryId`, automatically assigning a fresh `ProviderDoc` identity while preserving ancestry history up to `at`.
- **`Conversation.abort(context)`** withdraws queued inputs and cancels running generation and tool tasks cleanly (backs `/stop`).
- **`Conversation.watch(context, window)` / `Harness.observeConversation(...)`** streams serialized `ConversationView` updates (`entries` + `docs`, including `LiveDoc` streaming partials and active tool slots) to drive both Discord's throttled message streamer and HTTP SSE `/sessions/:id/events`.

---

## 2. Unified Provider Layer: APIs, OAuth & Local Agent CLIs

`@earendil-works/pi-ai@1.8.0` exposes `createModels()` (`MutableModels`) and `createProvider()` (`Provider`), where `Api = KnownApi | (string & {})` and any custom provider only needs to implement `ProviderStreams`:

```ts
interface ProviderStreams {
  stream(
    model: Model<Api>,
    context: TranscriptContext,
    options?: StreamOptions,
  ): AssistantMessageEventStream;
  streamSimple(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream;
}
```

This lets **all** LLM backends live inside the exact same `MutableModels` registry used by `pi-durable`:

1. **Built-in `@earendil-works/pi-ai` Providers (Direct API & OAuth):**
   - `anthropic`, `openai`, `openai-codex` (OAuth), `google`, `google-vertex`, `openrouter`, `github-copilot`, and custom OpenAI-compatible endpoints.
   - Native tool-calling loop owned completely by `pi-durable` (`CodingTools` + custom Effect tools + `@opencode/browse` MCP).
2. **Custom Local CLI Providers (`cli-claude`, `cli-codex`, `cli-agy`):**
   - Registered via `models.setProvider(createProvider({ id, name, auth, models, api }))` with ambient/keyless `auth` (verifying binary presence on disk).
   - Because they plug directly into `pi-ai`'s `Provider` contract inside `pi-durable`, **every `pi-durable` feature works uniformly across APIs and CLIs**:
     - Durable SQLite transcripts in `pi-durable.db`
     - Native Discord message-level thread forking (`conversation.fork(entryId)`)
     - Live mid-thread switching via `/model` (e.g., `cli-claude/opus` -> `cli-codex/gpt-6.2-sol` -> `cli-agy/gemini-4-neon` -> `anthropic/claude-sonnet-4-5`)
     - Clean cancellation on `/stop` (via `options.signal` killing the spawned CLI process)

---

## 3. Local Agent CLI Adapter Specifications

Verified binaries and flags on this Mac mini:

| Provider ID  | Binary                          | Headless Streaming Invocation                                                                                                                                | Structured Output (Dream / JSON) | Notes                                                                                                                                          |
| ------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli-claude` | `/Users/gabe/.local/bin/claude` | `claude -p --output-format stream-json --verbose --include-partial-messages --no-session-persistence --model <model> --effort <level> --system-prompt <sys>` | `--json-schema <schema>`         | Supports `--tools ""` (pure LLM mode) or full tool mode with `--dangerously-skip-permissions` + `--mcp-config <file>` + `--strict-mcp-config`. |
| `cli-codex`  | `/Users/gabe/.local/bin/codex`  | `codex exec --json --ephemeral --skip-git-repo-check --model <model> -c model_reasoning_effort=<level> -C <cwd>`                                             | `--output-schema <file>`         | Supports `-i <image>`, `--dangerously-bypass-approvals-and-sandbox` (or `-s <sandbox>`), and MCP servers via `-c mcp_servers...`.              |
| `cli-agy`    | `/Users/gabe/.local/bin/agy`    | `agy -p --output-format stream-json --disable-slash-commands --model <model> --effort <level> --mode auto --dangerously-skip-permissions`                    | `--json-schema <schema>`         | Supports `--add-dir <dir>` and inline `--settings <json>` (for MCP / per-turn config).                                                         |

### How `TranscriptContext` Maps to a CLI Turn

1. **History Serialization (Fork-Safe):**
   - `pi-durable` passes the exact fork-aware `TranscriptContext` (`systemPrompt` + `messages` up to the active branch tip) into `Provider.stream(model, context, options)`.
   - The CLI adapter renders prior user/assistant turns into a compact structured transcript prompt (with the latest user message clearly delineated) and passes the system prompt via `--system-prompt` (for `claude`) or a top system block (for `codex`/`agy`).
   - Because each CLI invocation uses ephemeral / non-persisted mode (`--no-session-persistence` / `--ephemeral`), `pi-durable` remains the single source of truth - forking off any historical Discord message always feeds the exact branch history into the CLI.
2. **NDJSON Streaming -> `AssistantMessageEventStream`:**
   - Each CLI adapter parses stdout line-by-line (NDJSON) and emits `start`, `thinking_delta`, `text_delta`, `text_end`, and `done` (or `error`) events into an `AssistantMessageEventStream` (via `lazyStream` from `@earendil-works/pi-ai`).
   - Passing `options.signal` (`AbortSignal`) terminates the child process (`SIGTERM` -> `SIGKILL` grace window) immediately on `/stop`.
3. **Tools When Backed by a CLI:**
   - **Pure LLM / Dream Mode:** Disable built-in CLI tools (e.g., `claude --tools ""` / `codex -s read-only`) and optionally attach `--json-schema` / `--output-schema` for structured dream consolidation or summarization.
   - **Full Agent Mode (Interactive Discord & Scheduled Jobs):**
     - The CLI uses its native local shell/file capabilities inside the channel's `cwd` (with `beansie-bot` secrets stripped from `env`).
     - `beansie-bot` exposes its own domain tools (`note_short_term`, `search_history`, `schedule_job`, `t3_thread_*`) via a local MCP endpoint on `http://127.0.0.1:4242/mcp` (alongside `@opencode/browse`), wired into the CLI via `--mcp-config` / `-c mcp_servers` / `--settings`.
     - Intermediate CLI tool calls are surfaced as status updates in Discord while the final assistant response commits durably to `pi-durable`.

---

## 4. Recommended Module Breakdown for Part 2 (`packages/server/src/runtime/`)

```text
packages/server/src/runtime/
├── models.ts              # Builds MutableModels: built-in pi-ai providers + registered CLI providers
├── cli-providers/
│   ├── shared.ts          # TranscriptContext -> prompt renderer, AbortSignal process runner, NDJSON -> AssistantMessageEventStream
│   ├── claude.ts          # cli-claude Provider (claude -p --output-format stream-json)
│   ├── codex.ts           # cli-codex Provider (codex exec --json)
│   └── agy.ts             # cli-agy Provider (agy -p --output-format stream-json)
├── host-env.ts            # NodeExecutionEnv factory (per-channel cwd, sanitized shellEnv, audit hook)
└── pi-durable.ts          # PiDurableService (Effect Layer.scoped over Harness.open + openNodeSqliteStorage)
```

### Golden Tests for Part 2 (per `beansie-tests`)

1. **`PiDurableService` lifecycle & fork recovery:** Create a conversation backed by SQLite + `@earendil-works/pi-ai`'s `faux` provider, submit 2 turns, fork at Entry 1, verify the fork sees only Entry 1's ancestry while the parent continues independently, then reopen storage from disk to prove crash recovery.
2. **CLI provider adapter framing & cancellation:** Unit test `cli-providers/shared.ts` NDJSON parsing -> `AssistantMessageEventStream` deltas, `TranscriptContext` rendering across forked turns, and `AbortSignal` process termination using a tiny local mock script.
