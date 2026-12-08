import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { NodeServices } from "@effect/platform-node";
import { ConfigProvider, Effect, FileSystem, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { AppConfig } from "../config.ts";
import { BackendRouter } from "./models.ts";

const CONFIG = `
models:
  default: faux/default
  channels:
    ops: faux/channel
`;

const testLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(`${baseDir}/config.yaml`, CONFIG);

    const models = createModels();
    const ids = ["default", "channel", "job", "nested/session"];
    models.setProvider(
      fauxProvider({ provider: "faux", models: ids.map((id) => ({ id })) }).provider,
    );
    return BackendRouter.layerModels(models).pipe(
      Layer.provide(AppConfig.layerFrom(baseDir, "config.yaml")),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
    );
  }),
).pipe(Layer.provide(NodeServices.layer));

describe("BackendRouter", () => {
  it("resolves session, then job, then channel, then default models", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const router = yield* BackendRouter;
        const resolveId = (...args: Parameters<typeof router.resolveModel>) =>
          router.resolveModel(...args).pipe(Effect.map((model) => model.id));

        const job = { jobModelOverride: "faux/job", channelName: "ops" };
        expect(yield* resolveId({ ...job, sessionModelOverride: "faux/nested/session" })).toBe(
          "nested/session",
        );
        expect(yield* resolveId({ ...job, sessionModelOverride: null })).toBe("job");
        expect(yield* resolveId({ channelName: "ops" })).toBe("channel");
        expect(yield* resolveId({ channelName: "constructor" })).toBe("default");
        expect(yield* resolveId()).toBe("default");

        const error = yield* Effect.flip(resolveId({ sessionModelOverride: "faux/missing" }));
        expect(error).toMatchObject({ reason: "unknown_model" });
      }).pipe(Effect.provide(testLayer)),
    );
  });
});
