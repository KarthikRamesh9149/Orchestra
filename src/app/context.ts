import type { FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { resolveRequestId } from "../lib/observability/correlation.js";

// Only registered templates are bounded and server-controlled. A raw request
// target can contain credentials and filenames even outside the query string.
export function requestRouteLabel(request: Pick<FastifyRequest, "routeOptions">): string {
  return request.routeOptions?.url || "[unmatched]";
}

export const requestContextPlugin = fp(async (fastify) => {
  fastify.addHook("onRequest", async (request, reply) => {
    request.requestId = resolveRequestId(request.headers["x-request-id"]);
    request.requestStartedAt = process.hrtime.bigint();
    request.appContext = fastify.appContext;
    reply.header("x-request-id", request.requestId);
    // Apply to denials, downloads, redirects and token exchange as well as
    // successful JSON. Static renderer assets have a separate cache policy.
    if (request.url.startsWith("/v1/") || request.url.split("?")[0] === "/metrics") {
      reply.header("Cache-Control", "private, no-store");
    }
  });

  fastify.addHook("onResponse", async (request, reply) => {
    const startedAt = request.requestStartedAt;
    if (!startedAt) {
      return;
    }

    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    const route = requestRouteLabel(request);
    request.appContext.telemetry.increment("orchestra_http_requests_total", {
      method: request.method,
      route,
      status_code: reply.statusCode
    });
    request.appContext.telemetry.observeDuration("orchestra_http_request_duration_ms", durationMs, {
      method: request.method,
      route,
      status_code: reply.statusCode
    });

    request.appContext.logger.info(
      {
        requestId: request.requestId,
        method: request.method,
        route,
        statusCode: reply.statusCode,
        durationMs: Number(durationMs.toFixed(2))
      },
      "http_request_completed"
    );
  });
});
