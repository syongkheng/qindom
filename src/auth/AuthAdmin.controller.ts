import { RequestHandler, Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { MandatoryTokenFilter } from "../middlewares/TokenFilter.js";
import { adminLimiter, requestLogLimiter } from "../middlewares/RateLimiter.js";
import { RequestLogStore, requestLogStore } from "../utils/logging/RequestLogStore.js";
import { RequestLogPageDto, RequestLogSummaryDto } from "../utils/logging/RequestLog.types.js";
import { getUser, requireRole, route } from "../utils/RequestUtilities.js";
import { TelegramLogMatrix, TelegramLogSubscriptionService } from "../utils/logging/TelegramLogSubscriptionService.js";
import { Roles } from "./Permission.js";
import { AuthAdminService } from "./AuthAdmin.service.js";
import {
  validateRequestLogQuery,
  validateTelegramChatIdParam,
  validateTelegramLogToggleBody,
  validateTelegramModuleKeyParam,
  validateUserIdParam,
  validateUserRolesBody,
} from "./Auth.validator.js";
import { AuthAdminUserDto, AuthUpdatedDto } from "./Auth.types.js";

/** Every admin route: a valid session (roles read from the DB row), then the admin limiter. */
const ADMIN_MIDDLEWARE = [MandatoryTokenFilter, adminLimiter];

/** The log reads: their own limiter, and never cached by a browser or proxy. */
const REQUEST_LOG_MIDDLEWARE: RequestHandler[] = [
  (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  },
  MandatoryTokenFilter,
  requestLogLimiter,
];

/**
 * `/auth/admin/*`, OWNER (SYSTEM_R5) only. Mounted by `createAuthController`.
 */
export default function createAuthAdminController(
  db: KnexSqlUtilities,
  requestLogs: RequestLogStore = requestLogStore,
): Router {
  const router = Router();
  const svc = new AuthAdminService(db);
  const telegramLogSubscriptions = new TelegramLogSubscriptionService(db);

  router.get(
    "/users",
    ADMIN_MIDDLEWARE,
    route("AuthAdminController.GET /admin/users", "Failed to load users", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      return cr.ok<AuthAdminUserDto[]>(await svc.listUsers());
    }),
  );

  router.post(
    "/users/:id/roles",
    ADMIN_MIDDLEWARE,
    route("AuthAdminController.POST /admin/users/:id/roles", "Failed to update roles", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      const userId = validateUserIdParam(req.params.id);
      const { roles } = validateUserRolesBody(req.body);
      return cr.ok<AuthUpdatedDto>(await svc.updateUserRoles(getUser(req).id, userId, roles));
    }),
  );

  router.get(
    "/request-logs",
    REQUEST_LOG_MIDDLEWARE,
    route("AuthAdminController.GET /admin/request-logs", "Failed to load request logs", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      return cr.ok<RequestLogPageDto>(await requestLogs.search(validateRequestLogQuery(req.query)));
    }),
  );

  router.get(
    "/request-logs/summary",
    REQUEST_LOG_MIDDLEWARE,
    route("AuthAdminController.GET /admin/request-logs/summary", "Failed to load request logs", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      return cr.ok<RequestLogSummaryDto>(await requestLogs.summary());
    }),
  );

  // Full chat × module matrix (every whitelisted chat with an active telegram_chat_id).
  router.get(
    "/telegram-log-subscriptions",
    ADMIN_MIDDLEWARE,
    route(
      "AuthAdminController.GET /admin/telegram-log-subscriptions",
      "Failed to load Telegram log subscriptions",
      async (req, cr) => {
        requireRole(req, Roles.OWNER);
        return cr.ok<TelegramLogMatrix>(await telegramLogSubscriptions.listMatrix());
      },
    ),
  );

  // Turns one chat's alerts for one module on/off; answers with the refreshed matrix.
  router.post(
    "/telegram-log-subscriptions/:chatId/:moduleKey",
    ADMIN_MIDDLEWARE,
    route(
      "AuthAdminController.POST /admin/telegram-log-subscriptions/:chatId/:moduleKey",
      "Failed to update Telegram log subscription",
      async (req, cr) => {
        requireRole(req, Roles.OWNER);
        const moduleKey = validateTelegramModuleKeyParam(req.params.moduleKey);
        const chatId = validateTelegramChatIdParam(req.params.chatId);
        const { enabled } = validateTelegramLogToggleBody(req.body);
        await telegramLogSubscriptions.setEnabled(chatId, moduleKey, enabled);
        return cr.ok<TelegramLogMatrix>(await telegramLogSubscriptions.listMatrix());
      },
    ),
  );

  return router;
}
