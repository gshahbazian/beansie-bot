import { createServer } from "node:http";
import { NodeHttpServer, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";

import { AlertsService } from "./alerts.ts";
import { BrowseService } from "./browse/client.ts";
import { AppConfig } from "./config.ts";
import { DiscordService } from "./discord/client.ts";
import { McpRouteLayer } from "./http-mcp.ts";
import { SessionsSseRouteLayer } from "./http-sse.ts";
import { BeansieApiLayer, LoopbackGuardLayer } from "./http.ts";
import { LogFilesLive } from "./logging.ts";
import { BeansieMcpService } from "./mcp/service.ts";
import { DreamService } from "./memory/dream.ts";
import { MemoryStore } from "./memory/store.ts";
import { CliStatusBus } from "./runtime/cli-providers/status.ts";
import { HostEnvironment } from "./runtime/host-env.ts";
import { BackendRouter } from "./runtime/models.ts";
import { PiDurableService } from "./runtime/pi-durable.ts";
import { GatewayDb } from "./storage/gateway-db.ts";
import { Transcripts } from "./storage/transcripts.ts";
import { T3CodeService } from "./t3/client.ts";
import { TelemetryLayer } from "./telemetry.ts";
import { SchedulerService } from "./watchers/scheduler.ts";

const NodeServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const { host, port } = yield* AppConfig;
    return NodeHttpServer.layer(() => createServer({ requestTimeout: 0 }), { host, port });
  }),
);

const StorageLive = Layer.mergeAll(GatewayDb.layer, Transcripts.layer);

const RuntimeLive = DreamService.layer.pipe(
  Layer.provideMerge(PiDurableService.layer),
  Layer.provideMerge(BeansieMcpService.layer),
  Layer.provideMerge(SchedulerService.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      BackendRouter.layer,
      MemoryStore.layer,
      T3CodeService.layer,
      BrowseService.layer,
      StorageLive,
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(CliStatusBus.layer, HostEnvironment.layer)),
);

const ObservabilityLive = TelemetryLayer.pipe(Layer.provideMerge(LogFilesLive));

const DiscordLive = DiscordService.layer.pipe(
  Layer.provideMerge(AlertsService.layer),
  Layer.provideMerge(RuntimeLive),
);

const HttpLive = BeansieMcpService.layerServing.pipe(
  Layer.provideMerge(
    HttpRouter.serve(
      Layer.mergeAll(BeansieApiLayer, SessionsSseRouteLayer, McpRouteLayer, LoopbackGuardLayer),
    ),
  ),
  Layer.provide(NodeServerLive),
  Layer.provide(DiscordLive),
);

const MainLive = HttpLive.pipe(
  Layer.provide(ObservabilityLive),
  Layer.provide(AppConfig.layer),
  Layer.provide(NodeServices.layer),
);

NodeRuntime.runMain(Layer.launch(MainLive));
