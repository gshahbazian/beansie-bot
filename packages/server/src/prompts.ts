import { readFileSync } from "node:fs";

import { Record as Rec } from "effect";

export const PROMPTS_DIR = new URL("../prompts/", import.meta.url);

export const PROMPT_FILES = {
  "compaction/system": "compaction/system.md",
  "compaction/instructions": "compaction/instructions.md",
  "compaction/focus": "compaction/focus.md",
  "summarize/system": "summarize/system.md",
  "summarize/instructions": "summarize/instructions.md",
  "dream/system": "dream/system.md",
  "dream/instructions": "dream/instructions.md",
  "discord/thread": "discord/thread.md",
  "discord/workspace": "discord/workspace.md",
  "discord/replies": "discord/replies.md",
  "memory/long-term-intro": "memory/long-term-intro.md",
  "memory/short-term-intro": "memory/short-term-intro.md",
  "tools/note-short-term": "tools/note-short-term.md",
  "tools/search-history": "tools/search-history.md",
  "tools/t3-projects": "tools/t3-projects.md",
  "tools/t3-start": "tools/t3-start.md",
  "tools/t3-send": "tools/t3-send.md",
  "tools/t3-show": "tools/t3-show.md",
  "tools/t3-stop": "tools/t3-stop.md",
  "tools/schedule-job": "tools/schedule-job.md",
  "tools/browse-tools": "tools/browse-tools.md",
  "tools/browse-call": "tools/browse-call.md",
} as const;

export type PromptId = keyof typeof PROMPT_FILES;

const loadPromptFile = (id: PromptId): string => {
  const text = readFileSync(new URL(PROMPT_FILES[id], PROMPTS_DIR), "utf8").trim();
  if (text === "") {
    throw new Error(`Prompt "${id}" is empty`);
  }
  return text;
};

export const PROMPT_IDS: ReadonlyArray<PromptId> = Rec.keys(PROMPT_FILES);

const loaded = new Map<PromptId, string>(PROMPT_IDS.map((id) => [id, loadPromptFile(id)]));

export const getPrompt = (id: PromptId): string => {
  const text = loaded.get(id);
  if (text === undefined) {
    throw new Error(`Unknown prompt "${id}"`);
  }
  return text;
};

const PLACEHOLDER = /\{\{(\w+)\}\}/gu;

export const renderTemplate = (
  template: string,
  vars: Readonly<Record<string, string>>,
): string => {
  const used = new Set<string>();
  const rendered = template.replaceAll(PLACEHOLDER, (_match, key: string) => {
    const value = Object.hasOwn(vars, key) ? vars[key] : undefined;
    if (value === undefined) {
      throw new Error(`Missing prompt variable "${key}"`);
    }
    used.add(key);
    return value;
  });
  for (const key of Object.keys(vars)) {
    if (!used.has(key)) {
      throw new Error(`Unused prompt variable "${key}"`);
    }
  }
  return rendered;
};

export const renderPrompt = (id: PromptId, vars: Readonly<Record<string, string>>): string =>
  renderTemplate(getPrompt(id), vars);
