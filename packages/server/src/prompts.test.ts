import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { getPrompt, PROMPT_FILES, PROMPT_IDS, PROMPTS_DIR, renderTemplate } from "./prompts.ts";

const listMarkdownFiles = (dir: string, prefix = ""): Array<string> => {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: Array<string> = [];
  for (const entry of entries) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...listMarkdownFiles(`${dir}/${entry.name}`, relative));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(relative);
    }
  }
  return files;
};

describe("prompts", () => {
  it("registers and loads every markdown prompt file without orphans", () => {
    for (const id of PROMPT_IDS) {
      expect(getPrompt(id).length).toBeGreaterThan(0);
    }

    const onDisk = listMarkdownFiles(fileURLToPath(PROMPTS_DIR)).toSorted();
    const registered = Object.values(PROMPT_FILES).toSorted();
    expect(onDisk).toEqual(registered);
  });

  it("renders placeholders and rejects missing or unused variables", () => {
    expect(
      renderTemplate("Hello {{name}} from {{place}}", { name: "Gabe", place: "Discord" }),
    ).toBe("Hello Gabe from Discord");
    expect(() => renderTemplate("Hello {{name}}", {})).toThrow('Missing prompt variable "name"');
    expect(() => renderTemplate("Hello {{name}}", { name: "Gabe", extra: "1" })).toThrow(
      'Unused prompt variable "extra"',
    );
  });
});
