import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  CancelledNotificationSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { BeansieMcpService } from "./mcp/service.ts";
import type { ActiveCliTurn } from "./mcp/service.ts";

const SERVER_INFO = { name: "beansie", version: "1.0.0" };

type McpService = BeansieMcpService["Service"];

const unauthorized = HttpServerResponse.text("Unauthorized", {
  status: 401,
  headers: { "www-authenticate": "Bearer" },
});

const methodNotAllowed = HttpServerResponse.text("Method Not Allowed", {
  status: 405,
  headers: { allow: "POST" },
});

const badRequest = HttpServerResponse.text("Bad Request", { status: 400 });

const makeServer = (
  mcp: McpService,
  turn: ActiveCliTurn,
  runPromise: <A>(effect: Effect.Effect<A>) => Promise<A>,
) => {
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...mcp.listTools()] }));

  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const controller = new AbortController();
    turn.inFlight.set(extra.requestId, controller);
    const signal = AbortSignal.any([extra.signal, controller.signal, turn.abortController.signal]);
    try {
      const output = await runPromise(
        mcp.callTool(turn, params.name, params.arguments ?? {}, signal),
      );
      return { content: [...output.content], isError: output.isError };
    } finally {
      if (turn.inFlight.get(extra.requestId) === controller) {
        turn.inFlight.delete(extra.requestId);
      }
    }
  });

  server.setNotificationHandler(CancelledNotificationSchema, ({ params }) => {
    if (params.requestId !== undefined) {
      turn.inFlight.get(params.requestId)?.abort(params.reason);
    }
  });

  return server;
};

const serveMcp = Effect.fnUntraced(function* (
  mcp: McpService,
  turn: ActiveCliTurn,
  request: HttpServerRequest.HttpServerRequest,
) {
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const { server, transport } = yield* Effect.acquireRelease(
    Effect.sync(() => ({
      server: makeServer(mcp, turn, runPromise),
      transport: new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true }),
    })),
    ({ server }) => Effect.promise(() => server.close()),
  );
  yield* Effect.promise(() => server.connect(transport));
  const webRequest = yield* HttpServerRequest.toWeb(request);
  const webResponse = yield* Effect.promise(() => transport.handleRequest(webRequest));
  const body = yield* Effect.promise(() => webResponse.arrayBuffer());
  return HttpServerResponse.fromWeb(new Response(body.byteLength === 0 ? null : body, webResponse));
}, Effect.scoped);

const handleMcp = (mcp: McpService) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const turn = yield* mcp.authenticate(request.headers.authorization);
    if (Option.isNone(turn)) {
      return unauthorized;
    }
    if (request.method !== "POST") {
      return methodNotAllowed;
    }
    return yield* serveMcp(mcp, turn.value, request).pipe(
      Effect.catchTag("RequestParseError", () => Effect.succeed(badRequest)),
    );
  });

export const McpRouteLayer = Layer.unwrap(
  Effect.map(BeansieMcpService, (mcp) => HttpRouter.add("*", "/mcp", handleMcp(mcp))),
);
