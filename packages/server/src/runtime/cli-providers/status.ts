import { Context, Layer, PubSub } from "effect";

export interface CliToolStatus {
  readonly conversationId: string;
  readonly invocationId: string;
  readonly submissionIds: ReadonlyArray<string>;
  readonly name: string;
  readonly detail: string;
}

export class CliStatusBus extends Context.Service<CliStatusBus, PubSub.PubSub<CliToolStatus>>()(
  "@beansie/server/runtime/CliStatusBus",
) {
  static readonly layer = Layer.effect(CliStatusBus, PubSub.unbounded<CliToolStatus>());
}
