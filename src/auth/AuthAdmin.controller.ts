import { Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { MandatoryTokenFilter } from "../middlewares/TokenFilter.js";
import { adminLimiter } from "../middlewares/RateLimiter.js";
import { getUser, requireRole, route } from "../utils/RequestUtilities.js";
import { TelegramLogMatrix, TelegramLogSubscriptionService } from "../utils/logging/TelegramLogSubscriptionService.js";
import { Roles } from "./Permission.js";
import { AuthAdminService } from "./AuthAdmin.service.js";
import {
  validateTelegramChatIdParam,
  validateTelegramLogToggleBody,
  validateTelegramModuleKeyParam,
  validateUserIdParam,
  validateUserRolesBody,
} from "./Auth.validator.js";
import { AuthAdminUserDto, AuthUpdatedDto } from "./Auth.types.js";

/** Every admin route: a valid session (roles read from the DB row), then the admin limiter. */
const ADMIN_MIDDLEWARE = [MandatoryTokenFilter, adminLimiter];

/**
 * `/auth/admin/*`, OWNER (SYSTEM_R5) only. Mounted by `createAuthController`.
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
      const { roles } = validateUserRolesBody(req.body);
      return cr.ok<AuthUpdatedDto>(await svc.updateUserRoles(getUser(req).id, userId, roles));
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
