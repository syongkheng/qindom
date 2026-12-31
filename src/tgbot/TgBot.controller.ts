import { Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { route } from "../utils/RequestUtilities.js";
import { requireOwner } from "../auth/AdminStepUp.js";
import { TgBotService } from "./TgBot.service.js";
import { validateAdminAlertsBody, validateAdminBody } from "./TgBot.validator.js";
import { TgAdminAddedDto, TgAdminDto, TgAdminRemovedDto, TgAdminUpdatedDto } from "./TgBot.types.js";

/** SYSTEM_R5-only bot-admin whitelist, mounted at `/img/admin` (the URL fndom already calls). */
export default function createTgBotController(db: KnexSqlUtilities): Router {
  const router = Router();
  const svc = new TgBotService(db);

  router.get(
    "/list",
    route("TgBotController.GET /list", "Failed to list admins", async (req, cr) => {
      requireOwner(req);
      return cr.ok<TgAdminDto[]>(await svc.listAdmins());
    }),
  );

  router.post(
    "/add",
    route("TgBotController.POST /add", "Failed to add admin", async (req, cr) => {
      requireOwner(req);
      const { telegramUserId } = validateAdminBody(req.body);
      await svc.addToWhitelist(telegramUserId);
      return cr.ok<TgAdminAddedDto>({ added: true });
    }),
  );

  router.post(
    "/remove",
    route("TgBotController.POST /remove", "Failed to remove admin", async (req, cr) => {
      requireOwner(req);
      const { telegramUserId } = validateAdminBody(req.body);
      return cr.ok<TgAdminRemovedDto>({ removed: await svc.removeFromWhitelist(telegramUserId) });
    }),
  );

  router.post(
    "/receives-alerts",
    route("TgBotController.POST /receives-alerts", "Failed to update the admin", async (req, cr) => {
      requireOwner(req);
      const { telegramUserId, receivesAlerts } = validateAdminAlertsBody(req.body);
      await svc.setReceivesAlerts(telegramUserId, receivesAlerts);
      return cr.ok<TgAdminUpdatedDto>({ updated: true });
    }),
  );

  return router;
}
