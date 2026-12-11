import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { NodeServices } from "@effect/platform-node";
import { ConfigProvider, DateTime, Effect, FileSystem, Layer, Option, Stream } from "effect";
import { describe, expect, it } from "vitest";
import type { Message, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";

import { BeansieMcpService } from "../mcp/service.ts";
import { BrowseService } from "../browse/client.ts";
import { AppConfig } from "../config.ts";
import { CliStatusBus } from "../runtime/cli-providers/status.ts";
import { HostEnvironment } from "../runtime/host-env.ts";
import { BackendRouter } from "../runtime/models.ts";
import { PiDurableService } from "../runtime/pi-durable.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import { T3CodeService } from "../t3/client.ts";
import { SchedulerService } from "../watchers/scheduler.ts";
import { MemoryStore } from "./store.ts";

const GENERAL = "200000000000000001";
const OPS = "200000000000000002";

const setup = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(
    `${baseDir}/config.yaml`,
    "dataDir: ./data\nmodels:\n  default: faux/small\n",
  );
  const faux = fauxProvider({ provider: "faux", models: [{ id: "small" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const layer = PiDurableService.layer.pipe(
    Layer.provideMerge(BeansieMcpService.layerDisabled),
    Layer.provideMerge(SchedulerService.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        BackendRouter.layerModels(models),
        GatewayDb.layer,
        MemoryStore.layer,
        T3CodeService.layer,
        BrowseService.layerDisabled,
      ),
    ),
    Layer.provide(Layer.mergeAll(CliStatusBus.layer, HostEnvironment.layerFrom(baseDir))),
    Layer.provide(AppConfig.layerFrom(baseDir, "config.yaml")),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
  );
  return { faux, layer };
});

const systemSections = (context: TranscriptContext | undefined) =>
  (context?.messages ?? []).flatMap((message) =>
    message.role === "system" && message.sections !== undefined ? [message.sections] : [],
  );

const toolResultText = (message: Message) => {
  if (message.role !== "toolResult") {
    return [];
  }
  const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
  return [{ name: message.toolName, isError: message.isError, text: text.join("") }];
};

describe("memoryExtension", () => {
  it("injects memory sections, patches only short-term memory after a note, and searches history", async () => {
    const program = Effect.gen(function* () {
      const { faux, layer } = yield* setup();
      const requests: Array<TranscriptContext> = [];
      const call =
        (name: string, args: ToolCall["arguments"]): FauxResponseFactory =>
        (context) => {
          requests.push(context);
          return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
        };
      faux.setResponses([
        call("note_short_term", { note: "Reviewing the Phase 2A PR", section: "Focus" }),
        call("search_history", { query: "deploy", channelId: OPS, limit: 5 }),
        call("search_history", { query: "deploy", channelId: "ops" }),
        call("note_short_term", { note: "x".repeat(9000) }),
        (context) => {
          requests.push(context);
          return fauxAssistantMessage("noted");
        },
      ]);

      yield* Effect.gen(function* () {
        const db = yield* GatewayDb;
        const record = (discordMessageId: string, discordChannelId: string, text: string) =>
          db.recordMessage({
            discordMessageId,
            discordChannelId,
            sessionId: "1",
            entryId: "1",
            role: "user",
            contentText: text,
            createdAt: DateTime.makeUnsafe("2026-12-01T09:30:00.000Z"),
          });
        yield* record("300000000000000001", GENERAL, "deploy the bot tonight");
        yield* record("300000000000000002", OPS, `deploy finished ${"ok ".repeat(200)}`);

        const pi = yield* PiDurableService;
        const sessionId = yield* pi.createSession();
        yield* Stream.runDrain(pi.sendMessage(sessionId, "remember this"));

        const [first] = systemSections(requests[0]);
        expect(Object.keys(first ?? {})).toEqual(
          expect.arrayContaining(["long-term-memory", "short-term-memory"]),
        );
        expect(first?.["long-term-memory"]).toContain("### MEMORY.md\n# Memory");
        expect(first?.["short-term-memory"]).not.toContain("Phase 2A");

        const patches = systemSections(requests[1]).slice(1);
        expect(patches).toHaveLength(1);
        expect(Object.keys(patches[0] ?? {})).toEqual(["short-term-memory"]);
        expect(patches[0]?.["short-term-memory"]).toMatch(
          /## Focus\n- \[\d{4}-\d{2}-\d{2}\] Reviewing the Phase 2A PR/u,
        );

        const session = Option.getOrThrow(yield* pi.getSession(sessionId));
        const results = session.messages.flatMap(({ message }) => toolResultText(message));
        expect(results).toEqual([
          { name: "note_short_term", isError: false, text: "Saved to short-term memory." },
          {
            name: "search_history",
            isError: false,
            text: expect.stringMatching(
              /^\[2026-12-01 09:30\] <#200000000000000002> \(user\): deploy finished (ok ?){90,}o?…$/u,
            ),
          },
          {
            name: "search_history",
            isError: true,
            text: expect.stringContaining("channelId?: Discord snowflake"),
          },
          {
            name: "note_short_term",
            isError: true,
            text: expect.stringContaining("Short-term memory is full: short-term.md would be"),
          },
        ]);
      }).pipe(Effect.provide(layer));
    });

    await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(NodeServices.layer)));
  });
});
