import { Request, Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { getUser, route } from "../utils/RequestUtilities.js";
import {
  guestbookCreateLimiter,
  notesCodeRequestLimiter,
  notesCodeVerifyLimiter,
  resetNotesCodeRequestCount,
} from "../middlewares/RateLimiter.js";
import { JWT_COOKIE } from "../utils/AuthCookieUtilities.js";
import { UNLOCK_HEADER } from "./Guestbook.constants.js";
import type { NoteCodes } from "./Guestbook.codes.js";
import { GuestbookAdminService } from "./GuestbookAdmin.service.js";
import type { GuestbookRelay } from "./Guestbook.relay.js";
import {
  validateCoupleEmailBody,
  validateCreateBody,
  validateCueBody,
  validateEventBody,
  validateExtrasBody,
  validateIdParam,
  validateUnlockBody,
} from "./Guestbook.validator.js";
import {
  GuestbookAdminEventDto,
  GuestbookAdminGuestListDto,
  GuestbookAdminListDto,
  GuestbookAdminMessageListDto,
  GuestbookCueDto,
  GuestbookDeletedDto,
  GuestbookNotesCodeSentDto,
  GuestbookUnlockDto,
  GuestbookReplayDto,
  GuestbookReplayNoteListDto,
  GuestbookUpdatedDto,
} from "./Guestbook.types.js";

const CSV_CONTENT_TYPE = "text/csv; charset=utf-8";
const CSV_DISPOSITION = 'attachment; filename="guestbook.csv"';

/** What an unlock of the secret notes is checked against: this session, and the token it sent. */
const proof = (req: Request) => {
  const unlock = req.headers[UNLOCK_HEADER];
  return {
    externalId: getUser(req).externalId,
    sessionToken: String(req.cookies?.[JWT_COOKIE] ?? ""),
    unlockToken: typeof unlock === "string" ? unlock : undefined,
  };
};

/** The signed-in user and the guestbook they name; the service checks that they may reach it. */
const ids = (req: Request) => [getUser(req).id, validateIdParam(req.params.id)] as const;

/** Owners: the creator and the couple of a guestbook. Mounted at `/guestbook/admin` (JWT + CSRF). */
export default function createGuestbookAdminController(
  db: KnexSqlUtilities,
  relay: GuestbookRelay,
  codes?: NoteCodes,
): Router {
  const router = Router();
  const svc = new GuestbookAdminService(db, relay, codes);

  router.get(
    "/events",
    route("GuestbookAdminController.GET /events", "Failed to load your guestbooks", async (req, cr) =>
      cr.ok<GuestbookAdminListDto>(await svc.list(getUser(req).id)),
    ),
  );

  router.post(
    "/events",
    guestbookCreateLimiter,
    route("GuestbookAdminController.POST /events", "Failed to create the guestbook", async (req, cr) => {
      const body = validateCreateBody(req.body);
      return cr.ok<GuestbookAdminEventDto>(await svc.create(getUser(req).id, body));
    }),
  );

  router.get(
    "/events/:id",
    route("GuestbookAdminController.GET /events/:id", "Failed to load the guestbook", async (req, cr) =>
      cr.ok<GuestbookAdminEventDto>(await svc.get(...ids(req))),
    ),
  );

  router.post(
    "/events/:id",
    route("GuestbookAdminController.POST /events/:id", "Failed to save the guestbook", async (req, cr) => {
      const body = validateEventBody(req.body);
      return cr.ok<GuestbookAdminEventDto>(await svc.update(...ids(req), body));
    }),
  );

  router.post(
    "/events/:id/delete",
    route("GuestbookAdminController.POST /events/:id/delete", "Failed to delete the guestbook", async (req, cr) =>
      cr.ok<GuestbookDeletedDto>(await svc.remove(...ids(req))),
    ),
  );

  router.post(
    "/events/:id/couple-email",
    route("GuestbookAdminController.POST /events/:id/couple-email", "Failed to save the email", async (req, cr) => {
      const body = validateCoupleEmailBody(req.body);
      return cr.ok<GuestbookUpdatedDto>(await svc.setCoupleEmail(...ids(req), body, proof(req)));
    }),
  );

  router.post(
    "/events/:id/notes/code",
    notesCodeRequestLimiter,
    route("GuestbookAdminController.POST /events/:id/notes/code", "Failed to send the code", async (req, cr) =>
      cr.ok<GuestbookNotesCodeSentDto>(await svc.sendNotesCode(...ids(req), proof(req))),
    ),
  );

  router.post(
    "/events/:id/notes/unlock",
    notesCodeVerifyLimiter,
    route("GuestbookAdminController.POST /events/:id/notes/unlock", "Failed to check the code", async (req, cr) => {
      const { code } = validateUnlockBody(req.body);
      const unlocked = await svc.unlockNotes(...ids(req), code, proof(req));
      resetNotesCodeRequestCount(getUser(req).id);
      return cr.ok<GuestbookUnlockDto>(unlocked);
    }),
  );

  router.post(
    "/events/:id/rotate-join-link",
    route(
      "GuestbookAdminController.POST /events/:id/rotate-join-link",
      "Failed to change the join link",
      async (r, cr) => cr.ok<GuestbookAdminEventDto>(await svc.rotateJoinLink(...ids(r))),
    ),
  );

  router.post(
    "/events/:id/rotate-wall-key",
    route(
      "GuestbookAdminController.POST /events/:id/rotate-wall-key",
      "Failed to change the wall link",
      async (r, cr) => cr.ok<GuestbookAdminEventDto>(await svc.rotateWallKey(...ids(r))),
    ),
  );

  router.post(
    "/events/:id/cue",
    route("GuestbookAdminController.POST /events/:id/cue", "Failed to play the moment", async (req, cr) => {
      const { cue } = validateCueBody(req.body);
      return cr.ok<GuestbookCueDto>(await svc.cue(...ids(req), cue));
    }),
  );

  router.post(
    "/events/:id/extras",
    route("GuestbookAdminController.POST /events/:id/extras", "Failed to update the screen", async (req, cr) => {
      const body = validateExtrasBody(req.body);
      return cr.ok<GuestbookAdminEventDto>(await svc.setExtras(...ids(req), body));
    }),
  );

  router.get(
    "/events/:id/guests",
    route("GuestbookAdminController.GET /events/:id/guests", "Failed to load guests", async (req, cr) =>
      cr.ok<GuestbookAdminGuestListDto>(await svc.listGuests(...ids(req))),
    ),
  );

  router.post(
    "/events/:id/guests/:guestId/delete",
    route(
      "GuestbookAdminController.POST /events/:id/guests/:guestId/delete",
      "Failed to remove the guest",
      async (r, cr) => cr.ok<GuestbookDeletedDto>(await svc.removeGuest(...ids(r), validateIdParam(r.params.guestId))),
    ),
  );

  router.get(
    "/events/:id/messages",
    route("GuestbookAdminController.GET /events/:id/messages", "Failed to load messages", async (req, cr) =>
      cr.ok<GuestbookAdminMessageListDto>(await svc.listMessages(...ids(req), proof(req))),
    ),
  );

  for (const [action, hidden] of [
    ["hide", true],
    ["unhide", false],
  ] as const) {
    router.post(
      `/events/:id/messages/:messageId/${action}`,
      route(
        `GuestbookAdminController.POST /events/:id/messages/:messageId/${action}`,
        "Failed to update the message",
        async (req, cr) =>
          cr.ok<GuestbookUpdatedDto>(await svc.setHidden(...ids(req), validateIdParam(req.params.messageId), hidden)),
      ),
    );
  }

  router.post(
    "/events/:id/messages/:messageId/delete",
    route(
      "GuestbookAdminController.POST /events/:id/messages/:messageId/delete",
      "Failed to delete the message",
      async (r, cr) =>
        cr.ok<GuestbookDeletedDto>(await svc.deleteMessage(...ids(r), validateIdParam(r.params.messageId))),
    ),
  );

  router.get(
    "/events/:id/replay",
    route("GuestbookAdminController.GET /events/:id/replay", "Failed to load the day", async (req, cr) =>
      cr.ok<GuestbookReplayDto>(await svc.replay(...ids(req))),
    ),
  );

  router.get(
    "/events/:id/replay/notes",
    route("GuestbookAdminController.GET /events/:id/replay/notes", "Failed to load the notes", async (req, cr) =>
      cr.ok<GuestbookReplayNoteListDto>(await svc.replayNotes(...ids(req), proof(req))),
    ),
  );

  router.get(
    "/events/:id/export",
    route("GuestbookAdminController.GET /events/:id/export", "Failed to export messages", async (req, _cr, res) => {
      const csv = await svc.exportCsv(...ids(req), proof(req));
      res.setHeader("Content-Type", CSV_CONTENT_TYPE);
      res.setHeader("Content-Disposition", CSV_DISPOSITION);
      res.setHeader("Cache-Control", "no-store");
      res.end(csv);
    }),
  );

  return router;
}
