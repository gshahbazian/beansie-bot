import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { DateTime, Effect, Schema } from "effect";
import type { Context as ChordContext } from "@earendil-works/chord/context";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";

import { DiscordId } from "../discord-id.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import { LONG_TERM_FILES, MemoryStore, SHORT_TERM_FILE } from "./store.ts";
import type { MessageRecord } from "../storage/message-record.ts";
import type { MemoryError, MemoryFile, MemorySnapshot } from "./store.ts";

export const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 25;
const MAX_SNIPPET_CHARS = 300;

const LONG_TERM_INTRO =
  "Long-term memory about the user, curated nightly. Treat it as background knowledge; do not edit these files directly.";
const SHORT_TERM_INTRO =
  "Short-term working memory (the last few days). Record new facts worth keeping with note_short_term.";

const NoteArgs = Schema.Struct({
  note: Schema.String,
  section: Schema.optional(Schema.String),
});

const SearchArgs = Schema.Struct({
  query: Schema.String.check(Schema.isPattern(/\S/u, { expected: "a non-blank query" })),
  channelId: Schema.optional(DiscordId),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_SEARCH_LIMIT })),
  ),
});

const decodeNoteArgs = Schema.decodeUnknownEffect(NoteArgs);
const decodeSearchArgs = Schema.decodeUnknownEffect(SearchArgs);

const noteParameters = {
  type: "object",
  properties: {
    note: {
      type: "string",
      description: "One concise fact, focus, or open loop to remember for the next few days",
    },
    section: {
      type: "string",
      description: 'Optional "## " heading to file the note under, such as "Open loops"',
    },
  },
  required: ["note"],
  additionalProperties: false,
} as const;

const searchParameters = {
  type: "object",
  properties: {
    query: { type: "string", description: "Words to search for in past Discord messages" },
    channelId: {
      type: "string",
      description: "Optional Discord channel or thread ID (a 17-19 digit snowflake) to search in",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: MAX_SEARCH_LIMIT,
      description: `Maximum number of results (default ${DEFAULT_SEARCH_LIMIT})`,
    },
  },
  required: ["query"],
  additionalProperties: false,
} as const;

const textResult = (text: string, isError = false): ToolExecutionResult => ({
  output: [{ type: "text", text }],
  isError,
});

const renderFiles = (snapshot: MemorySnapshot, files: ReadonlyArray<MemoryFile>) =>
  files.map((file) => `### ${file}\n${snapshot.prompt[file]}`).join("\n\n");

const formatSnippet = (text: string) => {
  const flat = text.replaceAll(/\s+/gu, " ").trim();
  return flat.length > MAX_SNIPPET_CHARS ? `${flat.slice(0, MAX_SNIPPET_CHARS - 1)}…` : flat;
};

export const formatHit = (record: MessageRecord) => {
  const stamp = DateTime.formatIso(record.createdAt).slice(0, 16).replace("T", " ");
  return `[${stamp}] <#${record.discordChannelId}> (${record.role}): ${formatSnippet(record.contentText)}`;
};

const noteFailure = (error: MemoryError) => {
  if (error.reason !== "over_budget") {
    return error.message;
  }
  return `Short-term memory is full: ${error.message}. Keep notes concise, or ask the user to run /dream to consolidate memory.`;
};

export const memoryExtension = Effect.gen(function* () {
  const store = yield* MemoryStore;
  const db = yield* GatewayDb;
  const runPromise = Effect.runPromiseWith(yield* Effect.context());
  const pinned = new WeakMap<object, MemorySnapshot>();

  const readSnapshot = () => runPromise(store.snapshot);

  const longTerm = section("long-term-memory", async (_input, context: ChordContext) => {
    const snapshot = await readSnapshot();
    pinned.set(context, snapshot);
    return `${LONG_TERM_INTRO}\n\n${renderFiles(snapshot, LONG_TERM_FILES)}`;
  });

  const shortTerm = section("short-term-memory", async (_input, context: ChordContext) => {
    const snapshot = pinned.get(context) ?? (await readSnapshot());
    pinned.delete(context);
    return `${SHORT_TERM_INTRO}\n\n${renderFiles(snapshot, [SHORT_TERM_FILE])}`;
  });

  const runTool = (effect: Effect.Effect<string, string>) =>
    runPromise(
      effect.pipe(
        Effect.map((text) => textResult(text)),
        Effect.catch((error) => Effect.succeed(textResult(error, true))),
      ),
    );

  const noteShortTerm = defineTool({
    name: "note_short_term",
    description:
      "Add a dated note to short-term memory (short-term.md) so it is remembered in later conversations. Keep notes short; nightly consolidation promotes lasting facts to long-term memory.",
    parameters: noteParameters,
    replay: "unsafe",
    execute: (args) =>
      runTool(
        decodeNoteArgs(args).pipe(
          Effect.mapError(() => "Expected { note: string, section?: string }."),
          Effect.flatMap((note) => store.appendShortTerm(note).pipe(Effect.mapError(noteFailure))),
          Effect.as("Saved to short-term memory."),
        ),
      ),
  });

  const searchHistory = defineTool({
    name: "search_history",
    description:
      "Full-text search over past Discord messages with the user, optionally limited to one channel or thread ID. Returns timestamped snippets.",
    parameters: searchParameters,
    replay: "safe",
    execute: (args) =>
      runTool(
        decodeSearchArgs(args).pipe(
          Effect.mapError(
            () =>
              `Expected { query: string, channelId?: Discord snowflake, limit?: 1-${MAX_SEARCH_LIMIT} }.`,
          ),
          Effect.flatMap(({ query, channelId, limit }) =>
            db
              .searchHistory(query, {
                discordChannelId: channelId,
                limit: limit ?? DEFAULT_SEARCH_LIMIT,
              })
              .pipe(Effect.mapError(() => "Could not search message history.")),
          ),
          Effect.map((hits) =>
            hits.length === 0 ? "No matching messages." : hits.map(formatHit).join("\n"),
          ),
        ),
      ),
  });

  return defineExtension({
    name: "memory",
    sections: [longTerm, shortTerm],
    tools: [noteShortTerm, searchHistory],
  });
});
