import { homedir } from "node:os";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Context, Layer } from "effect";

export class HostEnvironment extends Context.Service<
  HostEnvironment,
  {
    readonly defaultCwd: string;
    readonly executionEnv: (cwd?: string) => NodeExecutionEnv;
  }
>()("@beansie/server/runtime/HostEnvironment") {
  static readonly layerFrom = (defaultCwd: string) =>
    Layer.succeed(HostEnvironment, {
      defaultCwd,
      executionEnv: (cwd = defaultCwd) => new NodeExecutionEnv({ cwd }),
    });

  static readonly layer = HostEnvironment.layerFrom(homedir());
}
