import { describe, expect, it } from "vitest";

import { completedBlocks, formatPreview, formatReply, splitDiscordMessage } from "./format.ts";

const MAX_LENGTH = 2000;

const codeLines = (label: string, count: number) =>
  Array.from({ length: count }, (_, index) => `const ${label}${index} = "${"x".repeat(40)}";`);

const isBalanced = (chunk: string, marker: string) => chunk.split(marker).length % 2 === 1;

describe("Discord reply formatting", () => {
  it("previews only completed blocks and never inside an open code fence", () => {
    expect(completedBlocks("First paragraph.\n\nSecond is still being wri")).toBe(
      "First paragraph.",
    );
    expect(completedBlocks("A full line\nand a partial")).toBe("");
    expect(completedBlocks("Intro\n\n- one\n- two\n\n```ts\nconst a = 1;\n\nconst b")).toBe(
      "Intro\n\n- one\n- two",
    );
    expect(completedBlocks("Intro\n\n```ts\nconst a = 1;\n\n```\nAfter the fen")).toBe(
      "Intro\n\n```ts\nconst a = 1;\n\n```",
    );
  });

  it("keeps oversized previews to whole blocks", () => {
    const longParagraph = `${"word ".repeat(420).trim()}.`;
    expect(formatPreview(`Intro.\n\n${longParagraph}`)).toBe("Intro.\n...");
    expect(formatPreview(longParagraph)).toBe("");
    const longFence = ["```ts", ...codeLines("ts", 60), "```"].join("\n");
    expect(formatPreview(`Intro.\n\n${longFence}`)).toBe("Intro.\n...");
  });

  it("splits prose and fenced code into balanced chunks without losing content", () => {
    const paragraph = `${"word ".repeat(150).trim()}.`;
    const typescript = codeLines("ts", 60);
    const shell = codeLines("sh", 50);
    const emoji = "😀".repeat(1500);
    const text = [
      paragraph,
      paragraph,
      `\`\`\`ts\n${typescript.join("\n")}\n\`\`\``,
      paragraph,
      `~~~sh\n${shell.join("\n")}\n~~~`,
      emoji,
    ].join("\n\n");

    const chunks = splitDiscordMessage(text);

    expect(chunks.every((chunk) => chunk.length > 0 && chunk.length <= MAX_LENGTH)).toBe(true);
    expect(chunks.every((chunk) => isBalanced(chunk, "```") && isBalanced(chunk, "~~~"))).toBe(
      true,
    );
    expect(chunks.every((chunk) => chunk.isWellFormed())).toBe(true);

    const typescriptChunks = chunks.filter((chunk) => chunk.includes("const ts"));
    expect(typescriptChunks.length).toBeGreaterThan(1);
    expect(typescriptChunks.every((chunk) => chunk.includes("```ts\n"))).toBe(true);
    const lines = chunks.flatMap((chunk) => chunk.split("\n"));
    expect(lines.filter((line) => line.startsWith("const"))).toEqual([...typescript, ...shell]);
    expect(chunks.join("").match(/😀/gu)).toHaveLength(1500);
  });

  it("keeps literal backticks that land on a cut inside a long code line", () => {
    const longLine = `${"x".repeat(1990)}\`\`\``;
    const chunks = splitDiscordMessage(`\`\`\`ts\n${longLine}\nconst after = 1;\n\`\`\``);

    const code = chunks.map((chunk) => chunk.slice("```ts\n".length, -"\n```".length));
    expect(chunks.every((chunk) => chunk.startsWith("```ts\n") && chunk.endsWith("\n```"))).toBe(
      true,
    );
    expect(code.join("")).toBe(`${longLine}\nconst after = 1;`);
  });

  it("attaches replies over 6,000 characters behind a balanced preview", () => {
    const text = `Here it is:\n\n\`\`\`ts\n${codeLines("value", 150).join("\n")}\n\`\`\``;
    const parts = formatReply(text);

    expect(parts).toMatchObject([
      { recordedText: text, files: [{ name: "response.md", content: text }] },
    ]);
    const preview = parts[0]?.content ?? "";
    expect(preview.length).toBeLessThanOrEqual(MAX_LENGTH);
    expect(isBalanced(preview, "```")).toBe(true);
    expect(preview).toContain("response.md");
  });
});
