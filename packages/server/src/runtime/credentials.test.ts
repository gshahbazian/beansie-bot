import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import { FileCredentialStore } from "./credentials.ts";

describe("FileCredentialStore", () => {
  it("persists credentials owner-only and never overwrites an unreadable file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "beansie-credentials-"));
    onTestFinished(() => rm(dir, { recursive: true }));
    const file = join(dir, "data", "credentials.json");
    const store = new FileCredentialStore(file);
    const oauth = { type: "oauth", refresh: "r", access: "a", expires: 1, accountId: "x" } as const;

    await Promise.all([
      store.modify("openai", async () => ({ type: "api_key", key: "k" })),
      store.modify("openai-codex", async () => oauth),
    ]);

    const reopened = new FileCredentialStore(file);
    expect(await reopened.read("openai")).toEqual({ type: "api_key", key: "k" });
    expect(await reopened.read("openai-codex")).toEqual(oauth);
    expect((await stat(file)).mode % 0o1000).toBe(0o600);

    await writeFile(file, "{ broken");
    await expect(store.modify("openai", async () => oauth)).rejects.toThrow("Could not read");
    expect(await readFile(file, "utf8")).toBe("{ broken");
  });
});
