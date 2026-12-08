import { Effect, Layer, Schema } from "effect";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

export const HealthResponse = Schema.Struct({
  status: Schema.Literal("ok"),
  service: Schema.Literal("beansie-bot"),
});

export class SystemGroup extends HttpApiGroup.make("system").add(
  HttpApiEndpoint.get("health", "/health", {
    success: HealthResponse,
  }),
) {}

export class BeansieApi extends HttpApi.make("beansie-bot").add(SystemGroup) {}

const SystemGroupLive = HttpApiBuilder.group(BeansieApi, "system", (handlers) =>
  handlers.handle("health", () =>
    Effect.succeed({
      status: "ok" as const,
      service: "beansie-bot" as const,
    }),
  ),
);

export const BeansieApiLayer = HttpApiBuilder.layer(BeansieApi).pipe(
  Layer.provide(SystemGroupLive),
);
