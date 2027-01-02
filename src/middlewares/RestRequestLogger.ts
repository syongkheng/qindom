import { NextFunction, Request, Response } from "express";
import { createLogRef, logger, runWithLogRef } from "../utils/logging/Logger.js";
import { recordRequest } from "../utils/logging/RequestRecorder.js";
import { REQUEST_ID_HEADER } from "../utils/logging/RequestLog.types.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { Time } from "../constants/Time.js";

const LOG_TAG = "RestRequestLogger";
const UNAUTHORIZED = 401;
const MIN_ERROR_STATUS = 400;
/** nginx's status for "the client closed the request": nothing was answered. */
const CLIENT_CLOSED_REQUEST = 499;
/** How long a request whose client has left may still take before it is logged as never answered. */
export const ABORT_ANSWER_WAIT_MS = Time.MINUTE_MS;
/** fndom asks on every load whether there is a session: "no" is an ordinary answer, not a warning. */
const SESSION_CHECK_PATH = /^\/auth\/verification\/?$/i;
/** Reading the request log: nothing about it is written into the log it reads. */
const REQUEST_LOG_PATH = /^\/auth\/admin\/request-logs(\/|$)/i;

function logRequest(req: Request, res: Response, startedAt: number, aborted: boolean): void {
  const status = aborted && !res.writableEnded ? CLIENT_CLOSED_REQUEST : res.statusCode;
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
    userId: req.user?.externalId ?? req.apiKeyUserExternalId,
    expected: status === UNAUTHORIZED && SESSION_CHECK_PATH.test(path),
    aborted,
    // unknown paths are mostly bots scanning: printed, but not kept
    keep: !REQUEST_LOG_PATH.test(path) && !res.locals.unmatched,
  });
}

/**
 * For a client that left while we were still working: `done` runs once the handler ends the response
 * (no `finish` follows), so the one entry says how it went, a failure included.
 */
function whenAnswered(res: Response, done: () => void): void {
  const end = res.end as (...args: unknown[]) => Response;
  const timer = setTimeout(done, ABORT_ANSWER_WAIT_MS);
  timer.unref();
  res.end = function (this: Response, ...args: unknown[]) {
    const result = end.apply(this, args);
    clearTimeout(timer);
    done();
    return result;
  } as Response["end"];
}

/**
 * The first middleware of the app (app.ts), so CORS refusals, 429s, unreadable bodies and unknown paths
 * are logged too: gives the request an id and logs it once, when the response finishes or the client
 * gives up.
 */
export const RestRequestLogger = function (req: Request, res: Response, next: NextFunction) {
  const startedAt = Date.now();
  req.requestId = createLogRef("req");
  res.setHeader(REQUEST_ID_HEADER, req.requestId);

  const log = (aborted: boolean) => {
    if (res.locals.logged) return;
    res.locals.logged = true;
    try {
      logRequest(req, res, startedAt, aborted);
    } catch (err) {
      logger.error(LOG_TAG, `Failed to log ${req.requestId}: ${toMessage(err)}`);
    }
  };
  res.on("finish", () => log(false));
  // Also after every `finish`, where `log` does nothing. Never skip on `writableFinished`: a response ended
  // on an already dead socket (a client that left mid-upload) reads as finished, yet gets no `finish`.
  res.on("close", () => {
    if (res.writableEnded) return log(true);
    whenAnswered(res, () => log(true));
  });
  runWithLogRef(req.requestId, next);
};
