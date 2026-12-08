import { NodeHttpServer } from "@effect/platform-node";
import { Layer } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, it } from "vitest";

import { BeansieApiLayer } from "./http.ts";

describe("beansie-bot HTTP API", () => {
  it("responds to GET /health with ok status", async () => {
    const { handler, dispose } = HttpRouter.toWebHandler(
      BeansieApiLayer.pipe(
        Layer.provideMerge(HttpRouter.layer),
        Layer.provide(NodeHttpServer.layerHttpServices),
      ),
    );

    try {
      const response = await handler(new Request("http://127.0.0.1/health"));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        status: "ok",
        service: "beansie-bot",
      });
    } finally {
      await dispose();
    }
  });
});
