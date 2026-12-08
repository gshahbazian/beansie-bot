import { createServer } from "node:http";
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node";
import { Config, Layer } from "effect";
import { HttpRouter } from "effect/http";

import { BeansieApiLayer } from "./http.ts";

const ServerConfig = Config.all({
  host: Config.String("HOST").pipe(Config.withDefault("127.0.0.1")),
  port: Config.Port("PORT").pipe(Config.withDefault(4242)),
});

const HttpServerLive = HttpRouter.serve(BeansieApiLayer).pipe(
  Layer.provide(NodeHttpServer.layerConfig(createServer, ServerConfig)),
);

NodeRuntime.runMain(Layer.launch(HttpServerLive));
