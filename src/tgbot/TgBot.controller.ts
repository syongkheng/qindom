import { Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { requireRole, route } from "../utils/RequestUtilities.js";
import { Roles } from "../auth/Permission.js";
import { TgBotService } from "./TgBot.service.js";
import { validateAdminBody } from "./TgBot.validator.js";
import { TgAdminAddedDto, TgAdminDto, TgAdminRemovedDto } from "./TgBot.types.js";
import { trace } from "../utils/logging/Trace.js";

/** SYSTEM_R5-only bot-admin whitelist, mounted at `/img/admin` (the URL fndom already calls). */
export default function createTgBotController(db: KnexSqlUtilities): Router {
  const router = Router();
  const svc = new TgBotService(db);

  router.get(
    "/list",
    route("TgBotController.GET /list", "Failed to list admins", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      return cr.ok<TgAdminDto[]>(await svc.listAdmins());
    }),
  );

  router.post(
    "/add",
    route("TgBotController.POST /add", "Failed to add admin", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      const { telegramUserId } = trace.step("VALIDATION", "Request body", () => validateAdminBody(req.body));
      await svc.addToWhitelist(telegramUserId);
      return cr.ok<TgAdminAddedDto>({ added: true });
    }),
  );

  router.post(
    "/remove",
    route("TgBotController.POST /remove", "Failed to remove admin", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      const { telegramUserId } = trace.step("VALIDATION", "Request body", () => validateAdminBody(req.body));
      return cr.ok<TgAdminRemovedDto>({ removed: await svc.removeFromWhitelist(telegramUserId) });
    }),
  );

  return router;
}
