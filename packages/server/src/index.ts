import { createServer } from "node:http";
import { NodeHttpServer, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";

import { AppConfig } from "./config.ts";
import { DiscordService } from "./discord/client.ts";
import { BeansieApiLayer } from "./http.ts";
import { LogFilesLive } from "./logging.ts";
import { CliStatusBus } from "./runtime/cli-providers/status.ts";
import { HostEnvironment } from "./runtime/host-env.ts";
import { BackendRouter } from "./runtime/models.ts";
import { PiDurableService } from "./runtime/pi-durable.ts";
import { GatewayDb } from "./storage/gateway-db.ts";
import { Transcripts } from "./storage/transcripts.ts";

const NodeServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const { host, port } = yield* AppConfig;
    return NodeHttpServer.layer(createServer, { host, port });
  }),
);

const StorageLive = Layer.mergeAll(GatewayDb.layer, Transcripts.layer);

const RuntimeLive = PiDurableService.layer.pipe(
  Layer.provideMerge(BackendRouter.layer),
  Layer.provideMerge(Layer.mergeAll(CliStatusBus.layer, HostEnvironment.layer)),
);

const DiscordLive = DiscordService.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(StorageLive, RuntimeLive)),
);

const HttpLive = HttpRouter.serve(BeansieApiLayer).pipe(Layer.provide(NodeServerLive));

const MainLive = Layer.mergeAll(HttpLive, DiscordLive).pipe(
  Layer.provide(LogFilesLive),
  Layer.provide(AppConfig.layer),
  Layer.provide(NodeServices.layer),
);

NodeRuntime.runMain(Layer.launch(MainLive));
