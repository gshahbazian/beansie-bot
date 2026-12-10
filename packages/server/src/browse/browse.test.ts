import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Effect, Fiber, FileSystem, Schedule, Stream } from "effect";
import { describe, expect, it } from "vitest";

import { handle, recoverTurns, runScoped, setupDiscord } from "../discord/testing.ts";
import { PiDurableService, TurnEvent } from "../runtime/pi-durable.ts";
import { BrowseError, BrowseService } from "./client.ts";

const require = createRequire(import.meta.url);

const sdkModule = (subpath: string) =>
  pathToFileURL(
    require
      .resolve(`@modelcontextprotocol/sdk/${subpath}`)
      .replace(`${"/dist/cjs/"}`, "/dist/esm/"),
  ).href;

const pngChunk = (type: string, data: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
};

const makePng = (width: number, height: number) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.alloc(1 + width * 3, 0x80);
  row[0] = 0;
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(pixels)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
};

const SCREENSHOT = makePng(2400, 20);

const mockServer = () => `
import { appendFileSync } from "node:fs";
import { Server } from "${sdkModule("server/index.js")}";
import { StdioServerTransport } from "${sdkModule("server/stdio.js")}";
import { CallToolRequestSchema, ListToolsRequestSchema } from "${sdkModule("types.js")}";

const dir = process.argv[2];
const log = (file, line) => appendFileSync(dir + "/" + file, line + "\\n");
log("spawns", String(process.pid));
const tools = ["screenshot", "echo", "slow", "crash"].map((name) => ({
  name,
  description: "mock " + name,
  inputSchema: { type: "object" },
}));
const server = new Server({ name: "mock-browse", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async (request) => {
  const cursor = request.params?.cursor;
  log("lists", cursor ?? "start");
  return cursor === "page-2" ? { tools: tools.slice(2) } : { tools: tools.slice(0, 2), nextCursor: "page-2" };
});
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name, arguments: args = {} } = request.params;
  if (name === "screenshot") {
    return {
      content: [
        { type: "text", text: "captured" },
        { type: "image", data: "${SCREENSHOT.toString("base64")}", mimeType: "Image/PNG; charset=binary" },
      ],
    };
  }
  if (name === "echo") {
    return {
      content: [
        { type: "text", text: "echo " + JSON.stringify(args) },
        { type: "resource_link", uri: "https://example.com/page", name: "page" },
      ],
    };
  }
  if (name === "slow") {
    log("calls", "start " + args.label);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        log("calls", "end " + args.label);
        resolve({ content: [{ type: "text", text: "done " + args.label }] });
      }, args.ms);
      extra.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        log("calls", "cancelled " + args.label);
      });
    });
  }
  if (name === "crash") {
    process.exit(1);
  }
  return { content: [{ type: "text", text: "no such tool" }], isError: true };
});
await server.connect(new StdioServerTransport());
`;

const setupBrowse = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const script = `${dir}/mock-browse.mjs`;
  yield* fs.writeFileString(script, mockServer());
  const dataDir = `${dir}/data`;
  const options = { command: process.execPath, args: [script, dir], timeoutSeconds: 60, dataDir };
  const lines = (file: string) =>
    fs.readFileString(`${dir}/${file}`).pipe(
      Effect.map((text) => text.trim().split("\n").filter(Boolean)),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
  return { fs, dir, dataDir, layer: BrowseService.layerWith(options), lines };
});

const waitForLines = (
  read: Effect.Effect<ReadonlyArray<string>>,
  isReady: (lines: ReadonlyArray<string>) => boolean,
) =>
  read.pipe(
    Effect.repeat({ until: isReady, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("10 seconds"),
    Effect.orDie,
  );

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const imagesIn = (events: ReadonlyArray<TurnEvent>) =>
  events.flatMap((event) => {
    if (!TurnEvent.$is("ToolResult")(event)) {
      return [];
    }
    const images = event.images?.map(({ name: file, mimeType }) => ({ file, mimeType }));
    return [{ name: event.name, images }];
  });

const textOf = (output: ReadonlyArray<{ readonly type: string; readonly text?: string }>) =>
  output.flatMap((block) => (block.text === undefined ? [] : [block.text])).join("\n");

describe("BrowseService", () => {
  it("returns a clear error and spawns nothing when browse.command is unset", async () => {
    const program = Effect.gen(function* () {
      const browse = yield* BrowseService;
      expect(yield* browse.getHealth()).toEqual({ status: "disabled" });
      const error = yield* Effect.flip(browse.callTool({ tool: "screenshot" }));
      expect(error).toBeInstanceOf(BrowseError);
      expect(error.reason).toBe("disabled");
      expect(error.message).toContain("BROWSE_COMMAND");
    }).pipe(Effect.provide(BrowseService.layerDisabled));

    await runScoped(program);
  });

  it("connects lazily, saves screenshots, cancels timed-out calls, recovers from crashes, and cleans up", async () => {
    const pids: Array<number> = [];
    const program = Effect.gen(function* () {
      const { fs, dataDir, layer, lines } = yield* setupBrowse();

      yield* Effect.gen(function* () {
        const browse = yield* BrowseService;
        expect(yield* browse.getHealth()).toEqual({ status: "idle" });
        expect(yield* lines("spawns")).toEqual([]);

        const tools = yield* browse.listTools();
        expect(tools.map(({ name }) => name)).toEqual(["screenshot", "echo", "slow", "crash"]);
        yield* browse.listTools();
        expect(yield* lines("lists")).toEqual(["start", "page-2"]);
        expect(yield* browse.getHealth()).toEqual({ status: "connected" });

        const shot = yield* browse.callTool({ tool: "screenshot" });
        const saved = /Screenshot saved to (?<file>\S+\.png)/u.exec(textOf(shot))?.groups?.file;
        expect(saved?.startsWith(`${dataDir}/artifacts/`)).toBe(true);
        expect(Buffer.from(yield* fs.readFile(saved ?? "")).equals(SCREENSHOT)).toBe(true);
        const image = shot.find((block) => block.type === "image");
        expect(image?.type === "image" && image.data).not.toBe(SCREENSHOT.toString("base64"));

        const echoed = yield* browse.callTool({ tool: "echo", arguments: { url: "x" } });
        expect(textOf(echoed)).toContain('echo {"url":"x"}');
        expect(textOf(echoed)).toContain("https://example.com/page");

        const timedOut = yield* Effect.flip(
          browse.callTool({ tool: "slow", arguments: { ms: 5000, label: "a" }, timeoutSeconds: 1 }),
        );
        expect(timedOut.reason).toBe("timeout");
        yield* waitForLines(lines("calls"), (calls) => calls.includes("cancelled a"));

        const stopped = yield* browse
          .callTool({ tool: "slow", arguments: { ms: 5000, label: "b" } })
          .pipe(Effect.forkChild);
        yield* waitForLines(lines("calls"), (calls) => calls.includes("start b"));
        yield* Fiber.interrupt(stopped);
        yield* waitForLines(lines("calls"), (calls) => calls.includes("cancelled b"));

        yield* Effect.all(
          ["c", "d"].map((label) =>
            browse.callTool({ tool: "slow", arguments: { ms: 150, label } }),
          ),
          { concurrency: "unbounded" },
        );
        expect((yield* lines("calls")).slice(-4)).toEqual(["start c", "end c", "start d", "end d"]);

        const crashed = yield* Effect.flip(browse.callTool({ tool: "crash" }));
        expect(crashed.reason).toBe("connection_failed");
        expect(yield* browse.getHealth()).toEqual({ status: "error" });
        const again = yield* browse.callTool({ tool: "echo" });
        expect(textOf(again)).toContain("echo {}");
        yield* browse.listTools();
        expect(yield* lines("lists")).toHaveLength(4);

        pids.push(...(yield* lines("spawns")).map(Number));
        expect(pids).toHaveLength(2);
      }).pipe(Effect.provide(layer));

      expect(pids.some(isAlive)).toBe(false);
    });

    await runScoped(program);
  }, 30_000);

  it("posts browse_call screenshots with the reply, recovers them on replay, and falls back to text", async () => {
    const program = Effect.gen(function* () {
      const browse = yield* setupBrowse();
      const { baseDir, discord, faux, layer } = yield* setupDiscord({}, browse.layer);
      const localImage = `${baseDir}/local.png`;
      yield* browse.fs.writeFile(localImage, makePng(4, 4));
      const screenshotTurn = () => [
        fauxAssistantMessage(
          [
            fauxToolCall("browse_call", { tool: "screenshot" }),
            fauxToolCall("read", { path: localImage }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Here is the page."),
      ];
      faux.setResponses([...screenshotTurn(), ...screenshotTurn(), ...screenshotTurn()]);

      yield* Effect.gen(function* () {
        const pi = yield* PiDurableService;
        const sessionId = yield* pi.createSession();
        const request = Stream.unwrap(
          pi.startTurn(sessionId, "look", { requestId: "request-1" }),
        ).pipe(Stream.runCollect);
        const live = imagesIn(yield* request);
        expect(live).toEqual([
          { name: "browse_call", images: [{ file: "screenshot-1.png", mimeType: "image/png" }] },
          { name: "read", images: undefined },
        ]);
        expect(imagesIn(yield* request)).toEqual(live);

        yield* recoverTurns;
        const general = discord.addChannel("general");
        const first = discord.post(general, "show me");
        yield* handle(first);
        const reply = discord.replyTo(first);
        expect(reply?.content).toBe("Here is the page.");
        expect(reply?.files).toHaveLength(1);
        expect(reply?.files[0]).toBeInstanceOf(Uint8Array);

        discord.rejectImageUploads = true;
        const second = discord.post(general, "again");
        yield* handle(second);
        expect(discord.replyTo(second)).toMatchObject({ content: "Here is the page.", files: [] });
        expect([...second.reactions]).toEqual(["✅"]);
      }).pipe(Effect.provide(layer));
    });

    await runScoped(program);
  }, 30_000);
});
