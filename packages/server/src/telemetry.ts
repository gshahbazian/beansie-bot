import { NodeHttpClient } from "@effect/platform-node";
import {
  Array as Arr,
  Cause,
  Context,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Predicate,
  Tracer,
} from "effect";
import { Otlp, OtlpSerialization } from "effect/observability";

export interface ErrorCategory {
  readonly name: string;
  readonly message: string;
}

class ExportedError extends Error {
  constructor({ name, message }: ErrorCategory) {
    super(message);
    this.name = name;
    this.stack = `${name}: ${message}`;
  }
}

const stringField = (value: unknown, field: string) => {
  if (!Predicate.hasProperty(value, field)) {
    return undefined;
  }
  const found = value[field];
  return typeof found === "string" ? found : undefined;
};

export const errorCategory = (error: unknown): ErrorCategory => {
  const tag = stringField(error, "_tag");
  if (tag !== undefined) {
    return { name: tag, message: stringField(error, "reason") ?? tag };
  }
  if (error instanceof Error) {
    return { name: "Error", message: "unknown" };
  }
  return { name: "Unknown", message: "unknown" };
};

export const outcomeOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) {
    return "ok";
  }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return "interrupted";
  }
  const error = Cause.findErrorOption(exit.cause);
  if (Option.isNone(error)) {
    return "defect";
  }
  return errorCategory(error.value).message;
};

export type SpanAttributes = Readonly<Record<string, string | number | boolean>>;

export const traced =
  (
    name: string,
    attributes: SpanAttributes,
    outcome: (exit: Exit.Exit<unknown, unknown>) => string = outcomeOf,
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.onExit((exit) => Effect.annotateCurrentSpan("beansie.outcome", outcome(exit))),
      Effect.withSpan(name, { attributes }),
    );

const privateReason = (reason: Cause.Reason<unknown>) => {
  if (Cause.isFailReason(reason)) {
    return Cause.makeFailReason(new ExportedError(errorCategory(reason.error)));
  }
  if (Cause.isDieReason(reason)) {
    return Cause.makeDieReason(new ExportedError(errorCategory(reason.defect)));
  }
  return reason;
};

const privateExit = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) {
    return exit;
  }
  return Exit.failCause(Cause.fromReasons(exit.cause.reasons.map(privateReason)));
};

const privateTracer = (tracer: Tracer.Tracer) =>
  Tracer.make({
    span(options) {
      const span = tracer.span(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => end(endTime, privateExit(exit));
      return span;
    },
    context: tracer.context,
  });

const isPlainObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;

const SENSITIVE_KEYS = new Set(["cause", "error", "message", "stack", "stderr"]);

const exportedFields = (part: unknown) => {
  if (!isPlainObject(part)) {
    return [];
  }
  return [Object.fromEntries(Object.entries(part).filter(([key]) => !SENSITIVE_KEYS.has(key)))];
};

const privateMessage = (message: unknown) => {
  const [first, ...rest] = Arr.ensure<unknown>(message);
  const headline = typeof first === "string" ? first : errorCategory(first).name;
  return [headline, ...rest.flatMap(exportedFields)];
};

const privateLogger = <Output>(logger: Logger.Logger<unknown, Output>) =>
  Logger.make((options) =>
    logger.log({ ...options, message: privateMessage(options.message), cause: Cause.empty }),
  );

const OtlpLive = Otlp.layerFromConfig({
  resource: { serviceName: "beansie-bot" },
  loggerMergeWithExisting: true,
}).pipe(Layer.provide(OtlpSerialization.layerJson), Layer.provide(NodeHttpClient.layerUndici));

export const TelemetryLayer = Layer.unwrap(
  Effect.gen(function* () {
    const localLoggers = yield* Logger.CurrentLoggers;
    const exportPrivately = Effect.gen(function* () {
      const tracer = yield* Tracer.Tracer;
      const loggers = yield* Logger.CurrentLoggers;
      const exported = [...loggers].map((logger) =>
        localLoggers.has(logger) ? logger : privateLogger(logger),
      );
      return Context.make(Tracer.Tracer, privateTracer(tracer)).pipe(
        Context.add(Logger.CurrentLoggers, new Set(exported)),
      );
    });
    return Layer.effectContext(exportPrivately).pipe(Layer.provideMerge(OtlpLive));
  }),
);
