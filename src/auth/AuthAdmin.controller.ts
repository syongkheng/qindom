import { Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { MandatoryTokenFilter } from "../middlewares/TokenFilter.js";
import { adminLimiter } from "../middlewares/RateLimiter.js";
import {
  RecentRequestLogDto,
  RequestLogDaySummaryDto,
  RequestLogListDto,
  RequestLogMatchDto,
} from "../utils/logging/RequestLog.types.js";
import { getUser, requireRole, route } from "../utils/RequestUtilities.js";
import { TelegramLogMatrix, TelegramLogSubscriptionService } from "../utils/logging/TelegramLogSubscriptionService.js";
import { Roles } from "./Permission.js";
import { AuthAdminService } from "./AuthAdmin.service.js";
import {
  parseRecentLogsLimit,
  validateRequestIdParam,
  validateRequestLogListQuery,
  validateTelegramChatIdParam,
  validateTelegramLogToggleBody,
  validateTelegramModuleKeyParam,
  validateUserIdParam,
  validateUserRolesBody,
} from "./Auth.validator.js";
import { AuthAdminUserDto, AuthUpdatedDto } from "./Auth.types.js";
import { trace } from "../utils/logging/Trace.js";

/** Every admin route: a valid session (roles read from the DB row), then the admin limiter. */
const ADMIN_MIDDLEWARE = [MandatoryTokenFilter, adminLimiter];

/**
 * `/auth/admin/*`, OWNER (SYSTEM_R5) only. Mounted by `createAuthController`. Resource grants
 * (tb_aa_resource_access) never confer roles, so they never open these routes.
 */
export default function createAuthAdminController(db: KnexSqlUtilities): Router {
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
      const { roles } = trace.step("VALIDATION", "Request body", () => validateUserRolesBody(req.body));
      return cr.ok<AuthUpdatedDto>(await svc.updateUserRoles(getUser(req).id, userId, roles));
    }),
  );

  // The log routes answer with log data: `trace.omitResponseBody()` keeps it out of their own
  // request tree, so logs are never re-logged.

  // Newest N requests overall, for the dashboard's compact log widget. A distinct path
  // segment from /request-logs/:requestId, so the two never compete for a match.
  router.get(
    "/recent-request-logs",
    ADMIN_MIDDLEWARE,
    route("AuthAdminController.GET /admin/recent-request-logs", "Failed to load recent logs", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      trace.omitResponseBody();
      return cr.ok<RecentRequestLogDto[]>(svc.recentRequestLogs(parseRecentLogsLimit(req.query.limit)));
    }),
  );

  // Filtered list over the retained days (status class, day, method, path), cursor-paged.
  router.get(
    "/request-logs",
    ADMIN_MIDDLEWARE,
    route("AuthAdminController.GET /admin/request-logs", "Failed to list logs", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      trace.omitResponseBody();
      const query = validateRequestLogListQuery(req.query as Record<string, unknown>);
      return cr.ok<RequestLogListDto>(svc.listRequestLogs(query));
    }),
  );

  // Per-day request / 4xx / 5xx counts for the retained days. Registered before /:requestId
  // (which would reject "summary" as a malformed id anyway).
  router.get(
    "/request-logs/summary",
    ADMIN_MIDDLEWARE,
    route("AuthAdminController.GET /admin/request-logs/summary", "Failed to load log summary", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      trace.omitResponseBody();
      return cr.ok<RequestLogDaySummaryDto[]>(svc.requestLogSummary());
    }),
  );

  // Searches the request-log files for one request's rendered tree.
  router.get(
    "/request-logs/:requestId",
    ADMIN_MIDDLEWARE,
    route("AuthAdminController.GET /admin/request-logs/:requestId", "Failed to search logs", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      trace.omitResponseBody();
      return cr.ok<RequestLogMatchDto[]>(svc.findRequestLogs(validateRequestIdParam(req.params.requestId)));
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
        const { enabled } = trace.step("VALIDATION", "Request body", () => validateTelegramLogToggleBody(req.body));
        await telegramLogSubscriptions.setEnabled(chatId, moduleKey, enabled);
        return cr.ok<TelegramLogMatrix>(await telegramLogSubscriptions.listMatrix());
      },
    ),
  );

  return router;
}
