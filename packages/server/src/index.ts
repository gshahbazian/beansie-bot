import { createServer } from "node:http";
import { NodeHttpServer, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";

import { AppConfig } from "./config.ts";
import { BeansieApiLayer } from "./http.ts";

const NodeServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const { host, port } = yield* AppConfig;
    return NodeHttpServer.layer(createServer, { host, port });
  }),
);

const MainLive = HttpRouter.serve(BeansieApiLayer).pipe(
  Layer.provide(NodeServerLive),
  Layer.provide(AppConfig.layer),
  Layer.provide(NodeServices.layer),
);

NodeRuntime.runMain(Layer.launch(MainLive));
