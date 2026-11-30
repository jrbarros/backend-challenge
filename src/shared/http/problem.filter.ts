// One place where every failure becomes an answer: application/problem+json (RFC 9457) with the stable code, the correlation id and whether
// the same request is worth sending again, and `Retry-After` on a 503. Server errors are logged by their code, never by their text.
import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { toAppError } from "../errors";
import { currentCorrelationId, log } from "../logger";

@Catch()
export class ProblemFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<Request>();
    const error = toAppError(exception);
    const header = req.headers["x-correlation-id"];
    const correlationId =
      (res.locals?.correlationId as string | undefined) ??
      currentCorrelationId() ??
      (typeof header === "string" && header !== ""
        ? header
        : crypto.randomUUID());
    if (error.status >= 500)
      log.error({
        event: "request_failed",
        errorCode: error.code,
        correlationId,
      });
    res.status(error.status);
    if (error.retryAfterS !== undefined)
      res.setHeader("retry-after", String(error.retryAfterS));
    res.setHeader("content-type", "application/problem+json");
    res.send(
      JSON.stringify({
        type: "about:blank",
        title: error.code,
        status: error.status,
        errorCode: error.code,
        ...(error.detail === undefined ? {} : { detail: error.detail }),
        correlationId,
        retryable: error.retryable,
      }),
    );
  }
}
