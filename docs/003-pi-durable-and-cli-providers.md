# `beansie-bot` - `pi-durable` & CLI Provider Design (Part 2 Blueprint)

> Verified directly against `@earendil-works/pi-durable@1.8.0`, `@earendil-works/pi-ai@1.8.0`, `effect@4.2.1`, Part 1 code on `main`, and the local `claude`, `codex`, and `agy` CLIs on this Mac mini.

---

## 1. Verified `@earendil-works/pi-durable@1.8.0` & Effect 4.2 Integration

### Direct Dependencies

- Add `@earendil-works/chord` (`^1.8.0`) as a direct dependency of `packages/server/package.json` so `@earendil-works/chord/context` (`BACKGROUND_CONTEXT`, `withAbortSignal`, `withoutAbortSignal`) is explicitly declared rather than imported transitively.

### Harness Lifecycle (`Layer.effect` + Scoped Acquisition)

Effect 4.2 uses `Layer.effect` (which supports `Scope.Scope` directly via `Effect.acquireRelease`):

```ts
import path from "node:path";
import { BACKGROUND_CONTEXT, withoutAbortSignal } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { Effect } from "effect";

const acquireHarness = Effect.gen(function* () {
  const storage = yield* Effect.acquireRelease(
    Effect.tryPromise(() => openNodeSqliteStorage(path.join(dataDir, "pi-durable.db"))),
    (s) => Effect.promise(() => s.close(withoutAbortSignal(BACKGROUND_CONTEXT))),
  );

  const registry = createRegistry();
  registry.install(createCodingTools());
  registry.install(compactionFallbackExtension);

  const harness = yield* Effect.acquireRelease(
    Effect.tryPromise(() =>
      Harness.open(
        storage,
        {
          models: () => models,
          registry,
          env: (target) => createSanitizedHostEnv(resolveConversationCwd(target)),
          conversationCreated: (tx, conversation) => trackConversationIdentity(tx, conversation),
          onReport: (report) => logHarnessReport(report),
        },
        BACKGROUND_CONTEXT,
      ),
    ),
    (h) => Effect.promise(() => h.close(withoutAbortSignal(BACKGROUND_CONTEXT))),
  );

  yield* hydrateConversationIndex(harness);
  harness.resume();
  return harness;
});
```

Key verified runtime details:

- **Hydrate before `resume()`:** Opening `Harness` leaves recovered work paused until scheduling starts. `PiDurableService` hydrates its `providerSessionId -> conversationId` index from `ProviderDoc` **before** calling `harness.resume()`, so recovered CLI and tool runs resolve their conversation immediately.
- **Chord context bridging:** Bridge Effect fiber interruption into every `Harness` / `Conversation` call using `withAbortSignal(signal, BACKGROUND_CONTEXT)`, and pass `withoutAbortSignal(BACKGROUND_CONTEXT)` to both `harness.close(...)` and `storage.close(...)` during shutdown.
- **Conversation ownership:** All gateway-created conversations (channels, fresh threads, forks, scheduled runs) use `ownership: { kind: "ownerless" }`.
- **Core operations:**
  - `harness.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx)` creates durable root conversations.
  - `conversation.configure({ model: { provider, modelId }, thinkingLevel, cwd }, ctx)` updates the conversation's `ModelRef` (`{ provider, modelId }`), thinking level, or `cwd` in a durable commit (backs `/model`).
  - `conversation.submit(submission, ctx)` durably admits user input and returns a `Submission`; use `submission.wait(ctx)` to await terminal settlement.
  - `conversation.fork(at: EntryId, { ownership: { kind: "ownerless" }, agent }, ctx)` creates a new durable `Conversation` branched at `at` with a fresh `ProviderDoc.sessionId` while inheriting `AgentDoc.cwd`.
  - `conversation.abort(ctx)` cancels active generation and tool tasks cleanly (backs `/stop`).
  - `conversation.watch(ctx, window)` / `harness.observeConversation(...)` streams folded `ConversationView` updates (`entries` + `docs`, including `LiveDoc` streaming partials and native tool slots).

### Secret-Safe Host Environment & `cwd` Resolution

- **Environment isolation (`inheritEnv: false`):** `NodeExecutionEnv.shellEnv` overlays `process.env` by default (`getShellEnv(..., inheritEnv = true)`), so omitting a key from `shellEnv` still leaks `DISCORD_BOT_TOKEN` and provider API keys to child processes.
  - Wrap `NodeExecutionEnv` (or intercept via `createBashTool({ prepare })`) so every `exec` call sets `inheritEnv: false` and supplies an explicit sanitized `env` copy of `process.env` with `DISCORD_BOT_TOKEN` and LLM API keys removed.
  - Apply the exact same sanitized replacement `env` object to all CLI provider subprocess spawns (`claude`, `codex`, `agy`).
- **Per-conversation `cwd` across forks, rebindings & restarts:**
  - Persist `cwd` durably on each conversation's `AgentDoc` (`agent.cwd`, set on `createConversation` from the channel's configured project path or `$HOME`, and inherited/overridable on `fork`). This retains an independent `cwd` per durable `ConversationId` even if a Discord channel is later rebound in `channel_sessions`.
  - Use `HarnessOptions.conversationCreated` (which runs after `ProviderDoc` is initialized and before `options.agent` is applied) **only** to record `providerSessionId -> conversationId` (plus startup hydration before `harness.resume()`). Read the effective `cwd` from the conversation's committed `AgentDoc` (`conversation.agent(ctx)` / `target.cwd`, falling back to `$HOME`) rather than caching `cwd` during `conversationCreated`.
  - Both `HarnessOptions.env(target)` (using `target.cwd` / committed `AgentDoc.cwd`) and CLI providers (resolving `conversationId` from `options.sessionId`, then reading committed `AgentDoc.cwd`) resolve the exact same persisted `cwd`.
- **Audit logging in Part 2:** Log bash/tool execution summaries cleanly via structured `Effect.logInfo` in Part 2; persistent `tool_audit` SQLite storage lands with its migration when Phase 4 wires full Bash/Browse auditing.

---

## 2. Unified Provider Layer (`BackendRouter` & `MutableModels`)

### Built-in + Custom Providers & Credential Trust Boundary

- Initialize `MutableModels` using **`builtinModels({ credentials })`** from `@earendil-works/pi-ai/providers/all` (since `createModels()` starts empty).
- Provide a file-backed `CredentialStore` at `<dataDir>/credentials.json` (mode `0600`) so OAuth tokens (such as `openai-codex` or Claude OAuth) survive server restarts.
  - **Trust boundary:** `beansie-bot` intentionally runs full-access local bash and CLI tools under the same macOS user account (`gabe`) on this personal Mac mini. Mode `0600` and `inheritEnv: false` prevent accidental child-environment secret leakage and cross-user reads; OS-account isolation between the gateway and local shell tools is explicitly out of scope for this single-user host.
- Register local CLI providers (`cli-claude`, `cli-codex`, `cli-agy`) via `models.setProvider(createProvider({ id, name, auth, models, api }))`:
  - Each CLI provider registers a `default` model entry (`cli-claude/default`, `cli-codex/default`, `cli-agy/default`) plus named aliases/models; when `model.id === "default"`, the adapter omits `--model` so the CLI uses its own configured default.
  - Each CLI provider implements `auth: { apiKey: { resolve } }`, checking executable availability on disk and returning `{ auth: {} }` when present (or `undefined` when missing).
  - Runtime CLI authentication/login errors (e.g., expired CLI login) are reported distinctly as stream errors rather than conflated with a missing binary.

### `BackendRouter` Model Resolution

`BackendRouter` resolves the active `ModelRef` (`{ provider: string, modelId: string }`) with strict precedence:

1. `session.modelOverride`
2. `job.modelOverride`
3. `config.models.channels[channelKey]`
4. `config.models.default`

Resolution rules:

- Split model strings at the **first** `/` (`provider = raw.slice(0, idx)`, `modelId = raw.slice(idx + 1)`) so namespaced model IDs (e.g., `openrouter/anthropic/claude-sonnet-4.6`) stay intact.
- Canonical CLI IDs use `cli-claude/<model>`, `cli-codex/<model>`, and `cli-agy/<model>`. Shorthand aliases `cli/claude`, `cli/codex`, and `cli/agy` resolve to `cli-claude/default`, `cli-codex/default`, and `cli-agy/default`.
- Validate the resolved `{ provider, modelId }` against `models.getModel(provider, modelId)` and fail with a typed `ModelResolutionError` if unknown.
- Align `packages/server/src/config.ts` and `config.example.yaml` default model IDs with the installed `@earendil-works/pi-ai` catalog (e.g., `anthropic/claude-sonnet-4-6` and `anthropic/claude-opus-4-5` or `anthropic/claude-opus-5-5`).

---

## 3. Local Agent CLI Provider Specifications (`cli-claude`, `cli-codex`, `cli-agy`)

### Verified Binaries, Flags & Effort Mapping

| Provider ID  | Binary                          | Interactive Streaming Invocation                                                                                                                                                                | Supported Effort Levels                          | Structured Output        |
| ------------ | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------ |
| `cli-claude` | `/Users/gabe/.local/bin/claude` | `claude -p --output-format stream-json --verbose --include-partial-messages --no-session-persistence [--model <model>] [--effort <level>] --system-prompt <sys> --dangerously-skip-permissions` | `low`, `medium`, `high`, `xhigh`, `max`          | `--json-schema <schema>` |
| `cli-codex`  | `/Users/gabe/.local/bin/codex`  | `codex exec --json --ephemeral --skip-git-repo-check [--model <model>] [-c model_reasoning_effort=<level>] -C <cwd> --dangerously-bypass-approvals-and-sandbox`                                 | `low`, `medium`, `high`, `xhigh`, `max`, `ultra` | `--output-schema <file>` |
| `cli-agy`    | `/Users/gabe/.local/bin/agy`    | `agy -p --output-format stream-json --disable-slash-commands [--model <model>] [--effort <level>] --mode auto --dangerously-skip-permissions`                                                   | `low`, `medium`, `high`, `xhigh`, `max`          | `--json-schema <schema>` |

Notes on CLI behavior:

- `agy` exposes no no-persistence switch; each turn launches a fresh non-resumed invocation (omitting `-r`/`--continue`) and tolerates `agy`'s own local session files on disk.
- Map `SimpleStreamOptions.reasoning` (`minimal` -> `low`, `low` -> `low`, `medium` -> `medium`, `high` -> `high`, `xhigh` -> `xhigh`, `max` -> `max`) to each CLI's supported effort flags; omit `--effort` / `-c model_reasoning_effort` when unset, and omit `--model` when `model.id === "default"`.

### Shared Stream Contract (`stream` & `streamSimple`)

- `Harness` dispatches generation through `Models.streamSimple`, and provider-facing `TranscriptContext` contains only `{ messages }` (no `context.systemPrompt` property).
- Each CLI provider shares a single stream implementation across both `stream` and `streamSimple`:
  1. **System prompt replay:** Compute the effective system prompt using `getCurrentSystemPrompt(context.messages)` from `@earendil-works/pi-ai` (pass via `--system-prompt` for `claude`, or prepend as a system block for `codex`/`agy`).
  2. **Transcript replay:** Walk non-system `context.messages` in chronological order so forked branches replay exact ancestry:
     - `user` messages -> user turn block (compaction summaries already arrive as framed `user` text messages from `pi-durable`, so preserve their existing framing verbatim in order).
     - `assistant` messages -> assistant text plus compact summaries of any prior native `toolCall` blocks.
     - `toolResult` messages -> compact tool-result block tied to its tool name and call ID.
  3. **Image attachments:** Write `ImageContent` blocks to per-turn temporary files (cleaned up on stream termination): pass via `-i <file>` for `codex`; include temp file paths in the prompt for `claude`/`agy` in interactive mode; in tool-free mode where the CLI cannot read local files, emit a clear error if an image attachment is required.
  4. **Terminal event & process-tree guarantees:**
     - Wrap execution in `lazyStream` and guarantee **exactly one** terminal `done` or `error` event on every path (spawn error, non-zero exit, premature EOF without a final result event, malformed terminal payload, or abort) so `stream.result()` never hangs.
     - Spawn every CLI child in its own POSIX process group (`detached: true`). On `options.signal` abort, signal the entire process group (`process.kill(-pid, "SIGTERM")`) and keep the `SIGKILL` escalation timer armed even after the CLI leader exits, polling `process.kill(-pid, 0)` until `ESRCH` (or sending `SIGKILL` to `-pid` once the grace window elapses) before settling cancellation.

### Compaction & Side-Effect-Free Model-Only Routing

Because built-in compaction selects the conversation's model directly and local CLIs can run tools or user-configured hooks:

- **Compaction fallback hook (`CompactionHooks.beforeCompact`):** Install an extension implementing `beforeCompact` that intercepts compaction **before** `pi-durable` dispatches to the conversation's provider whenever the conversation uses a CLI provider (`cli-*`):
  - If a side-effect-free native API model is configured (e.g., `config.models.dream` or a dedicated native fallback model verified in `builtinModels`), serialize the source transcript (`compaction.messages`) into a **fresh, standalone summarization prompt** (clean system prompt + single user message, `tools: []`, with no historical system messages carrying prior tool declarations) and call `models.completeSimple(...)` forwarding `context.abortSignal`.
  - Accept and return `{ kind: "summary", summary }` only when `result.stopReason === "stop"`, the response contains zero tool calls, and the trimmed summary text is non-empty; otherwise return `{ kind: "decline" }` rather than risking side effects from CLI tools or hooks.
- **Single-use `AbortSignal` authorization in CLI adapters:** Do not infer interactive vs. model-only mode from `context.messages` or conversation-wide IDs. Instead, register a `GenerationHooks.beforeRequest` hook that records the request's `context.abortSignal` in a single-use `WeakSet<AbortSignal>`. Each CLI adapter consumes that authorization atomically via `authorizedSignals.delete(options.signal)` at stream start; any invocation without a valid, unconsumed generation `AbortSignal` fails fast with `CliModelOnlyUnsupportedError`.

### Turn-Scoped Status & Future Local MCP Bridge

- Because CLI-owned tool calls do not create native `pi-durable` `ToolSlot` entries and `Conversation.watch()` folds conversation-wide state:
  - Each `stream` / `streamSimple` invocation generates a unique `invocationId`, resolves the active `LiveDoc.run.inputs` (`SubmissionId[]`) for its `conversationId`, and publishes status events tagged with `{ conversationId, invocationId, submissionIds }` onto a `PubSub`. Consumers match events against their own `submissionId` (so queued submissions never receive status from an earlier run) while `Submission.wait()` reports terminal settlement.
- In Phase 3/4 (when `beansie-bot` domain tools `note_short_term`, `search_history`, `schedule_job`, `t3_*` and `@opencode/browse` are wired), CLI providers can attach to a local `127.0.0.1:4242/mcp` bridge using a short-lived per-invocation bearer token bound to the active turn's `conversationId`, `invocationId`, and `AbortSignal`. Enable MCP injection for `agy` only after verifying its exact `--settings` MCP configuration key.

---

## 4. Module Layout for Part 2 (`packages/server/src/runtime/`)

```text
packages/server/src/runtime/
├── models.ts              # builtinModels({ credentials }) + CLI provider registration + BackendRouter
├── credentials.ts         # File-backed CredentialStore (<dataDir>/credentials.json, 0600)
├── cli-providers/
│   ├── shared.ts          # TranscriptContext replay (getCurrentSystemPrompt), temp image cleanup, detached process-group runner, guaranteed terminal NDJSON -> AssistantMessageEventStream
│   ├── claude.ts          # cli-claude Provider
│   ├── codex.ts           # cli-codex Provider
│   └── agy.ts             # cli-agy Provider
├── host-env.ts            # Sanitized env builder + inheritEnv: false NodeExecutionEnv wrapper + AgentDoc.cwd resolver
└── pi-durable.ts          # PiDurableService (Layer.effect + acquireRelease, hydrate before resume(), CompactionHooks fallback, Chord Context bridge, turn-scoped status PubSub)
```

### Golden Tests for Part 2 (per `beansie-tests`)

1. **`PiDurableService` durability, fork, `cwd` & reopen recovery:** Create an ownerless conversation backed by SQLite + `@earendil-works/pi-ai`'s `faux` provider with a persisted `AgentDoc.cwd`, submit 2 turns, fork at Entry 1, confirm the fork inherits Entry 1 and `cwd` while the parent advances independently, close and reopen storage from disk, and verify resumed state and hydrated index.
2. **`BackendRouter` & sanitized host environment:** Verify precedence, first-slash splitting for namespaced IDs (`openrouter/anthropic/claude-sonnet-4.6`), `cli/*` -> `cli-*/default` alias resolution, catalog validation errors, and prove a sentinel secret in `process.env` does **not** leak through `createSanitizedHostEnv` (`inheritEnv: false`).
3. **CLI provider runner framing, wire fixtures, EOF & stubborn-descendant abort:**
   - Using a tiny local mock script, prove `TranscriptContext` replay (`getCurrentSystemPrompt` + prior turns), NDJSON `text_delta` -> `done`, premature EOF -> terminal `error` (never hanging `result()`), and `AbortSignal` terminating a spawned `SIGTERM`-ignoring descendant in the process group even after the leader exits.
   - Include one compact captured NDJSON fixture per CLI (`claude`, `codex`, `agy`) verifying each adapter's exact wire-event mapping to text deltas, status notices, and terminal success/failure.
