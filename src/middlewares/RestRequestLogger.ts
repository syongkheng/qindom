import { NextFunction, Request, Response } from "express";
import { createLogRef, logger, runWithLogRef } from "../utils/logging/Logger.js";
import { recordRequest } from "../utils/logging/RequestRecorder.js";
import { REQUEST_ID_HEADER } from "../utils/logging/RequestLog.types.js";
import { toMessage } from "../utils/ErrorUtilities.js";

const LOG_TAG = "RestRequestLogger";
const UNAUTHORIZED = 401;
const MIN_ERROR_STATUS = 400;
/** fndom asks on every load whether there is a session: "no" is an ordinary answer, not a warning. */
const SESSION_CHECK_PATH = /^\/auth\/verification\/?$/i;
/** Reading the request log: nothing about it is written into the log it reads. */
const REQUEST_LOG_PATH = /^\/auth\/admin\/request-logs(\/|$)/i;

function logRequest(req: Request, res: Response, startedAt: number): void {
  const status = res.statusCode;
  // browsers preflight nearly every call: only a refused one says anything
  if (req.method === "OPTIONS" && status < MIN_ERROR_STATUS) return;
  const [path] = req.originalUrl.split("?");
  recordRequest({
    ref: req.requestId!,
    req,
    url: req.originalUrl,
    status,
    ms: Date.now() - startedAt,
    errorCode: res.locals.errorCode,
    error: res.locals.errorDetail,
    userId: req.user?.id ?? req.apiKeyUserId,
    expected: status === UNAUTHORIZED && SESSION_CHECK_PATH.test(path),
    // unknown paths are mostly bots scanning: printed, but not kept
    keep: !REQUEST_LOG_PATH.test(path) && !res.locals.unmatched,
  });
}

/**
 * The first middleware of the app (app.ts), so CORS refusals, 429s, unreadable bodies and unknown paths
 * are logged too: gives the request an id and logs it when the response finishes.
 */
export const RestRequestLogger = function (req: Request, res: Response, next: NextFunction) {
  const startedAt = Date.now();
  req.requestId = createLogRef("req");
  res.setHeader(REQUEST_ID_HEADER, req.requestId);

  res.on("finish", () => {
    try {
      logRequest(req, res, startedAt);
    } catch (err) {
      logger.error(LOG_TAG, `Failed to log ${req.requestId}: ${toMessage(err)}`);
    }
  });
  runWithLogRef(req.requestId, next);
};
