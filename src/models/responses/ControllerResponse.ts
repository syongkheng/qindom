import { Request, Response } from "express";
import { IS_PRD } from "../../config/env.js";
import { logger } from "../../utils/logging/Logger.js";
import { describeError } from "../../utils/logging/ErrorDetail.js";

export const ResponseStatus = {
  OK: "Ok",
  KO: "Ko",
} as const;

const PRD_INTERNAL_ERROR_MESSAGE = "An internal error occurred. Please try again later.";

/**
 * Builds the `{ code, status, data }` envelope, sends it. The only place that should write responses.
 */
export class ControllerResponse {
  constructor(
    private readonly req: Request,
    private readonly res: Response,
  ) {}

  get requestId(): string | undefined {
    return this.req.requestId;
  }

  /**
   * 200 Ok. Always pass the DTO type so the controller shows what it returns: `cr.ok<XyzDto>(...)`.
   */
  ok<T>(data: T): Response {
    return this.res.status(200).json({ code: 200, status: ResponseStatus.OK, data });
  }

  /**
   * 500 Ko. `cause` carries the real exception so the log records what
   * actually failed (and where), not just the client-facing fallback text.
   * In prd the client only ever sees a generic message.
   */
  ko(data: unknown, cause: { source: string; error: unknown }): Response {
    this.noteError(cause.source, cause.error);
    return this.send(500, ResponseStatus.KO, IS_PRD ? PRD_INTERNAL_ERROR_MESSAGE : data);
  }

  /**
   * Keeps a 5xx's stack and causes for the request's log entry (RequestRecorder sanitises it); the client
   * never sees it. A failure after that entry was written (the client left long ago) is logged here instead.
   */
  noteError(source: string, error: unknown): void {
    const detail = describeError(error);
    this.res.locals.errorDetail = detail;
    if (this.res.locals.logged) logger.error(source, detail);
  }

  /** 401 Ko (plain-string body; the x-api-key contract in `ApiKeyFilter`). */
  badAuthorization(data: unknown): Response {
    return this.send(401, ResponseStatus.KO, data);
  }

  /** Any status. `status` is the envelope's status text (e.g. the exception name). */
  result(statusCode: number, status: string, data: unknown): Response {
    return this.send(statusCode, status, data);
  }

  private send(code: number, status: string, data: unknown): Response {
    const responseBody = { code, status, data };
    // The registry error code and message, for the request's log entry. A body without a code keeps
    // the log-only reason its sender put in `res.locals.errorCode`.
    if (code >= 400) {
      const body = data as { code?: string; message?: unknown } | null;
      this.res.locals.errorCode = body?.code ?? this.res.locals.errorCode;
      const message = typeof data === "string" ? data : body?.message;
      if (typeof message === "string") this.res.locals.errorDetail ??= message;
    }
    return this.res.status(code).json(responseBody);
  }
}
