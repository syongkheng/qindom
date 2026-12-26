import crypto from "crypto";
import { NextFunction, Request, Response } from "express";
import { TelegramLogSender } from "../utils/logging/TelegramLogSender.js";
import { sanitizePath } from "../utils/logging/LogSanitizer.js";
import { logger } from "../utils/logging/Logger.js";
import db from "../config/db/mysql.js";
import { TelegramLogSubscriptionService } from "../utils/logging/TelegramLogSubscriptionService.js";
import { resolveModuleKey } from "../utils/logging/TelegramLogModules.js";
import { clientIp } from "../utils/RequestUtilities.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { isGuestbookPublicPath } from "../guestbook/Guestbook.constants.js";
import { requestLogStore } from "../utils/logging/RequestLogStore.js";

const LOG_TAG = "RestRequestLogger";
const REQUEST_ID_PREFIX = "req_";
/** 12 hex chars (48 bits): the old 5-char ids collided within days of traffic. */
const REQUEST_ID_BYTES = 6;
/** Sent on every response, so a user can quote it and it can be found in the logs. */
export const REQUEST_ID_HEADER = "X-Request-Id";
/** 4xx and 5xx always alert every subscribed chat; muting only ever hides successes. */
const MIN_ERROR_STATUS = 400;
const MIN_SERVER_ERROR_STATUS = 500;

const telegramLogSubscriptionService = new TelegramLogSubscriptionService(db);

// Routes that fire frequently and add noise to Telegram: still logged, just not pushed to the Telegram log chat. Errors from these routes still alert.
const TELEGRAM_SILENT_ROUTES: { method: string; path: string }[] = [
  { method: "POST", path: "/analytics/collect" }, // every page view on every tracked site
  { method: "POST", path: "/camera/device/register" }, // every phone app launch
];

const pathWithoutQuery = (req: Request) => req.originalUrl.split("?")[0];

function isTelegramSilentRoute(req: Request, statusCode: number): boolean {
  const path = pathWithoutQuery(req);
  // Hundreds of guests: only our own failures (5xx) from the public guestbook are worth an alert.
  if (isGuestbookPublicPath(path)) return statusCode < MIN_SERVER_ERROR_STATUS;
  if (statusCode >= MIN_ERROR_STATUS) return false;
  return isRequestLogPath(path) || TELEGRAM_SILENT_ROUTES.some((r) => r.method === req.method && r.path === path);
}

/**
 * Which subscribed chats (every active `tb_telegram_admin` chat, see
 * `TelegramLogSubscriptionService`) get this request's Telegram alert. Errors and unmapped
 * routes go to every chat; a chat's per-module toggle only hides that module's successes.
 * Best-effort: a lookup failure sends no alert and never blocks the log line.
 */
async function resolveTelegramTargets(req: Request, statusCode: number): Promise<number[]> {
  if (isTelegramSilentRoute(req, statusCode)) return [];

  try {
    const allChatIds = await telegramLogSubscriptionService.listSubscribedChatIdsCached();
    if (!allChatIds.length) return [];

    const moduleKey = resolveModuleKey(pathWithoutQuery(req));
    if (statusCode >= MIN_ERROR_STATUS || !moduleKey) return allChatIds;

    const enabled: number[] = [];
    for (const chatId of allChatIds) {
      if (await telegramLogSubscriptionService.isEnabled(chatId, moduleKey)) enabled.push(chatId);
    }
    return enabled;
  } catch {
    return [];
  }
}

/** One line per finished request (never bodies or query strings), to the console and the Telegram chats. */
async function logRequest(req: Request, res: Response, startedAt: number): Promise<void> {
  const failed = res.statusCode >= MIN_ERROR_STATUS;
  const errorCode = res.locals.errorCode ? ` ${res.locals.errorCode}` : "";
  const line = `${req.requestId} ${req.method} ${sanitizePath(req.originalUrl)} ${res.statusCode}${errorCode} ${Date.now() - startedAt}ms ${clientIp(req)}`;
  logger[failed ? "warn" : "info"](LOG_TAG, line);
  TelegramLogSender.send(await resolveTelegramTargets(req, res.statusCode), line);
}

/** Reading the request log: successes don't alert, and nothing about it is written into the log it reads. */
function isRequestLogPath(path: string): boolean {
  return /^\/auth\/admin\/request-logs(\/|$)/i.test(path);
}

/** Keeps the request for the admin log search (RequestLogStore). */
async function storeRequest(req: Request, res: Response, startedAt: number): Promise<void> {
  if (isRequestLogPath(pathWithoutQuery(req))) return;
  const t = Date.now();
  await requestLogStore.append({
    t,
    id: req.requestId!,
    method: req.method,
    path: sanitizePath(req.originalUrl),
    status: res.statusCode,
    errorCode: res.locals.errorCode ?? null,
    ms: t - startedAt,
    ip: clientIp(req),
    userId: req.user?.id ?? req.apiKeyUserId,
    error: res.locals.errorDetail,
  });
}

/** First middleware of every route preset: gives the request an id and logs it when the response finishes. */
export const RestRequestLogger = function (req: Request, res: Response, next: NextFunction) {
  const startedAt = Date.now();
  req.requestId = REQUEST_ID_PREFIX + crypto.randomBytes(REQUEST_ID_BYTES).toString("hex");
  res.setHeader(REQUEST_ID_HEADER, req.requestId);

  // Nobody awaits this: a failure must be logged, never become an unhandled rejection.
  res.on("finish", () => {
    storeRequest(req, res, startedAt).catch((err) =>
      logger.error(LOG_TAG, `Failed to store ${req.requestId}: ${toMessage(err)}`),
    );
    logRequest(req, res, startedAt).catch((err) =>
      logger.error(LOG_TAG, `Failed to log ${req.requestId}: ${toMessage(err)}`),
    );
  });
  next();
};
