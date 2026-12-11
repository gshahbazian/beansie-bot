import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { Effect, FileSystem } from "effect";

import { BrowseService } from "./client.ts";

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

export const makePng = (width: number, height: number) => {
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

export const SCREENSHOT = makePng(2400, 20);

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

export const setupBrowse = Effect.fnUntraced(function* () {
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
