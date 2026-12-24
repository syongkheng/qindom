import { Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { requireRole, route } from "../utils/RequestUtilities.js";
import { Roles } from "../auth/Permission.js";
import { GuestbookAdminService } from "./GuestbookAdmin.service.js";
import type { GuestbookRelay } from "./Guestbook.relay.js";
import { validateEventBody, validateIdParam } from "./Guestbook.validator.js";
import {
  GuestbookAdminEventDto,
  GuestbookAdminEventResultDto,
  GuestbookAdminGuestListDto,
  GuestbookAdminMessageListDto,
  GuestbookDeletedDto,
  GuestbookUpdatedDto,
} from "./Guestbook.types.js";

const CSV_CONTENT_TYPE = "text/csv; charset=utf-8";
const CSV_DISPOSITION = 'attachment; filename="guestbook.csv"';

/** Organiser (SYSTEM_R5) only. Mounted at `/guestbook/admin` under `mw.auth` (JWT + CSRF). */
export default function createGuestbookAdminController(db: KnexSqlUtilities, relay: GuestbookRelay): Router {
  const router = Router();
  const svc = new GuestbookAdminService(db, relay);

  router.use((req, _res, next) => {
    requireRole(req, Roles.OWNER);
    next();
  });

  router.get(
    "/event",
    route("GuestbookAdminController.GET /event", "Failed to load the guestbook", async (_req, cr) =>
      cr.ok<GuestbookAdminEventResultDto>(await svc.getEvent()),
    ),
  );

  router.post(
    "/event",
    route("GuestbookAdminController.POST /event", "Failed to save the guestbook", async (req, cr) => {
      const body = validateEventBody(req.body);
      return cr.ok<GuestbookAdminEventDto>(await svc.saveEvent(body));
    }),
  );

  router.post(
    "/event/rotate-join-link",
    route("GuestbookAdminController.POST /event/rotate-join-link", "Failed to change the join link", async (_r, cr) =>
      cr.ok<GuestbookAdminEventDto>(await svc.rotateJoinLink()),
    ),
  );

  router.post(
    "/event/rotate-wall-key",
    route("GuestbookAdminController.POST /event/rotate-wall-key", "Failed to change the wall link", async (_r, cr) =>
      cr.ok<GuestbookAdminEventDto>(await svc.rotateWallKey()),
    ),
  );

  router.get(
    "/guests",
    route("GuestbookAdminController.GET /guests", "Failed to load guests", async (_req, cr) =>
      cr.ok<GuestbookAdminGuestListDto>(await svc.listGuests()),
    ),
  );

  router.post(
    "/guests/:id/delete",
    route("GuestbookAdminController.POST /guests/:id/delete", "Failed to remove the guest", async (req, cr) =>
      cr.ok<GuestbookDeletedDto>(await svc.removeGuest(validateIdParam(req.params.id))),
    ),
  );

  router.get(
    "/messages",
    route("GuestbookAdminController.GET /messages", "Failed to load messages", async (_req, cr) =>
      cr.ok<GuestbookAdminMessageListDto>(await svc.listMessages()),
    ),
  );

  for (const [action, hidden] of [
    ["hide", true],
    ["unhide", false],
  ] as const) {
    router.post(
      `/messages/:id/${action}`,
      route(`GuestbookAdminController.POST /messages/:id/${action}`, "Failed to update the message", async (req, cr) =>
        cr.ok<GuestbookUpdatedDto>(await svc.setHidden(validateIdParam(req.params.id), hidden)),
      ),
    );
  }

  router.post(
    "/messages/:id/delete",
    route("GuestbookAdminController.POST /messages/:id/delete", "Failed to delete the message", async (req, cr) =>
      cr.ok<GuestbookDeletedDto>(await svc.deleteMessage(validateIdParam(req.params.id))),
    ),
  );

  router.get(
    "/export",
    route("GuestbookAdminController.GET /export", "Failed to export messages", async (_req, _cr, res) => {
      const csv = await svc.exportCsv();
      res.setHeader("Content-Type", CSV_CONTENT_TYPE);
      res.setHeader("Content-Disposition", CSV_DISPOSITION);
      res.setHeader("Cache-Control", "no-store");
      res.end(csv);
    }),
  );

  return router;
}
