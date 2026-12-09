import { DateTime, Effect, Layer, Schedule, Stream } from "effect";
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { PiDurableService } from "./runtime/pi-durable.ts";
import type { PiDurableError } from "./runtime/pi-durable.ts";

const KEEPALIVE_INTERVAL = "15 seconds";
const SSE_HEADERS = { "cache-control": "no-cache", connection: "keep-alive" };

const encoder = new TextEncoder();
const keepalive = encoder.encode(": keepalive\n\n");

const frame = (event: string, data: unknown) =>
  encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

const failureResponse = (error: PiDurableError) => {
  if (error.reason === "session_not_found") {
    return HttpServerResponse.json({ message: error.message }, { status: 404 });
  }
  return HttpServerResponse.json({ message: "The session runtime failed" }, { status: 500 });
};

const SSE_RESPONSE = { contentType: "text/event-stream", headers: SSE_HEADERS };

const openStream = Effect.fnUntraced(function* (
  pi: PiDurableService["Service"],
  sessionId: string,
) {
  const connectedAt = DateTime.formatIso(yield* DateTime.now);
  const observation = yield* pi.observeSession(sessionId);
  const events = Stream.concat(
    Stream.make(
      frame("hello", { sessionId, connectedAt }),
      frame("snapshot", observation.snapshot),
    ),
    observation.deltas.pipe(
      Stream.map((delta) => frame("delta", delta)),
      Stream.ignore,
    ),
  );
  const keepalives = Stream.fromSchedule(Schedule.spaced(KEEPALIVE_INTERVAL)).pipe(
    Stream.map(() => keepalive),
  );
  const body = events.pipe(Stream.merge(keepalives, { haltStrategy: "left" }));
  return HttpEffect.scopeTransferToStream(HttpServerResponse.stream(body, SSE_RESPONSE));
});

const checkSession = Effect.fnUntraced(function* (
  pi: PiDurableService["Service"],
  sessionId: string,
) {
  yield* Effect.scoped(pi.observeSession(sessionId));
  return HttpServerResponse.empty({ status: 200, ...SSE_RESPONSE });
});

const streamEvents = (pi: PiDurableService["Service"]) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { id: sessionId = "" } = yield* HttpRouter.params;
    if (request.method === "HEAD") {
      return yield* checkSession(pi, sessionId);
    }
    return yield* openStream(pi, sessionId);
  }).pipe(Effect.catchTag("PiDurableError", failureResponse));

export const SessionsSseRouteLayer = Layer.unwrap(
  Effect.map(PiDurableService, (pi) =>
    HttpRouter.add("GET", "/sessions/:id/events", streamEvents(pi)),
  ),
);
