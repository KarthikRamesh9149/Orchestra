import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppContext } from "../types/index.js";
import { requestRouteLabel } from "./context.js";
import { toAppError } from "./errors.js";

export function registerStructuredErrorHandler<TApp extends { setErrorHandler: (...args: any[]) => unknown }>(
  app: TApp,
  context: AppContext
) {
  app.setErrorHandler((error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    const appError = toAppError(error);
    context.logger.error(
      {
        method: request.method,
        route: requestRouteLabel(request),
        requestId: request.requestId,
        errorCode: appError.code,
        errorType: error instanceof Error ? error.name : "non_error"
      },
      "request_failed"
    );
    void reply.code(appError.statusCode).send({
      data: null,
      meta: { requestId: request.requestId },
      error: {
        code: appError.code,
        message: appError.message,
        details: appError.details ?? null
      }
    });
  });
}
