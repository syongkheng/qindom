import type { IncomingMessage } from "node:http";
import { clientIp } from "../RequestUtilities.js";
import { toMessage } from "../ErrorUtilities.js";
import { logger, LogLevel } from "./Logger.js";
import { sanitizeError, sanitizePath, sanitizeText } from "./LogSanitizer.js";
import { requestSource } from "./RequestSource.js";
import { requestLogStore } from "./RequestLogStore.js";
import { hideLibraryFrames } from "./StackFrames.js";

// What one finished request (or refused WebSocket upgrade) leaves behind: its terminal line and its
// record in the searchable log. Never bodies, query strings or headers (the source label is derived).

const LOG_TAG = "RequestRecorder";
const MIN_CLIENT_ERROR = 400;
const MIN_SERVER_ERROR = 500;
/** `POST` is the longest method the API takes. */
const METHOD_WIDTH = 4;
/** A bot's endless URL shouldn't bury the lines around it. */
const MAX_LINE_PATH_LENGTH = 200;
const MAX_REASON_LENGTH = 160;
/** The log's word for a client that left before the answer reached it. */
const CLIENT_ABORTED = "client_aborted";

export interface FinishedRequest {
  /** The `X-Request-Id`. */
  ref: string;
  req: IncomingMessage;
  /** The raw URL; its query string and secret segments are dropped here. */
  url: string;
  status: number;
  ms: number;
  errorCode?: string;
  /** The error message, or for a 5xx the stack and causes. */
  error?: string;
  /** The signed-in user's (or API key owner's) external id. */
  userId?: string;
  /** A 4xx that is normal (a signed-out session check) and shouldn't look like a warning. */
  expected?: boolean;
  /** The client left before the answer reached it. */
  aborted?: boolean;
  /** Keep it for the admin log search. */
  keep: boolean;
}

function levelOf({ status, expected, aborted }: FinishedRequest): LogLevel {
  if (status >= MIN_SERVER_ERROR) return LogLevel.ERROR;
  if (aborted) return LogLevel.WARN;
  return status >= MIN_CLIENT_ERROR && !expected ? LogLevel.WARN : LogLevel.OK;
}

/** "forbidden_access: Origin not allowed": the code and the error's first line. */
function reasonOf(errorCode: string | undefined, error: string | undefined): string {
  const [first] = sanitizeError(error ?? "").split("\n");
  return [errorCode && sanitizeText(errorCode), first.slice(0, MAX_REASON_LENGTH)].filter(Boolean).join(": ");
}

export function recordRequest(finished: FinishedRequest): void {
  const { ref, req, url, status, ms, errorCode, error, userId, aborted } = finished;
  const method = req.method ?? "GET";
  const path = sanitizePath(url);
  const ip = clientIp(req);
  const { origin, referer } = req.headers;
  const source = requestSource({ origin, referer, path: url.split("?")[0] });

  const level = levelOf(finished);
  let summary = `${method.padEnd(METHOD_WIDTH)} ${path.slice(0, MAX_LINE_PATH_LENGTH)} [${source}] ${ms}ms ${ip}`;
  if (userId) summary += ` u:${userId}`;
  if (level !== LogLevel.OK) {
    const reason = [aborted && CLIENT_ABORTED, reasonOf(errorCode, error)].filter(Boolean).join(": ");
    summary += ` | ${reason || "no reason given"} | ${ref}`;
  }
  const detail = level === LogLevel.ERROR && error ? sanitizeError(hideLibraryFrames(error)) : undefined;
  logger.request(level, status, summary, ref, detail);

  if (!finished.keep) return;
  requestLogStore
    .append({
      t: Date.now(),
      id: ref,
      method,
      path,
      status,
      errorCode: errorCode ?? (aborted ? CLIENT_ABORTED : null),
      ms,
      ip,
      source,
      userId,
      error,
    })
    .catch((err) => logger.error(LOG_TAG, `Failed to store ${ref}: ${toMessage(err)}`));
}
