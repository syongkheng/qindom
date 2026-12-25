import { Request, Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { route } from "../utils/RequestUtilities.js";
import { guestbookTokenLimiter } from "../middlewares/RateLimiter.js";
import { GuestbookService } from "./Guestbook.service.js";
import type { GuestbookRelay } from "./Guestbook.relay.js";
import { GUEST_TOKEN_HEADER, WALL_KEY_HEADER } from "./Guestbook.constants.js";
import { validateAvatarBody, validateJoinBody, validateMessageBody } from "./Guestbook.validator.js";
import {
  GuestbookJoinedDto,
  GuestbookMeDto,
  GuestbookPostedDto,
  GuestbookPublicEventDto,
  GuestbookWallDto,
} from "./Guestbook.types.js";

const header = (req: Request, name: string): string | undefined => {
  const value = req.headers[name];
  return typeof value === "string" && value ? value : undefined;
};

/**
 * Guests and the wall (mounted at `/guestbook` with `mw.guestbook`). No accounts: the join token in the
 * path, then the guest's own `X-Guest-Token`; the wall sends `X-Wall-Key`.
 */
export default function createGuestbookController(db: KnexSqlUtilities, relay: GuestbookRelay): Router {
  const router = Router();
  const svc = new GuestbookService(db, relay);

  router.get(
    "/join/:token",
    route("GuestbookController.GET /join/:token", "Failed to load the guestbook", async (req, cr) =>
      cr.ok<GuestbookPublicEventDto>(await svc.publicEvent(req.params.token)),
    ),
  );

  router.post(
    "/join/:token",
    guestbookTokenLimiter,
    route("GuestbookController.POST /join/:token", "Failed to join the guestbook", async (req, cr) => {
      const body = validateJoinBody(req.body);
      return cr.ok<GuestbookJoinedDto>(await svc.join(req.params.token, body, header(req, GUEST_TOKEN_HEADER)));
    }),
  );

  router.get(
    "/me",
    guestbookTokenLimiter,
    route("GuestbookController.GET /me", "Failed to load your avatar", async (req, cr) =>
      cr.ok<GuestbookMeDto>(await svc.me(header(req, GUEST_TOKEN_HEADER))),
    ),
  );

  router.post(
    "/me/avatar",
    guestbookTokenLimiter,
    route("GuestbookController.POST /me/avatar", "Failed to update your avatar", async (req, cr) => {
      const body = validateAvatarBody(req.body);
      return cr.ok<GuestbookMeDto>(await svc.updateAvatar(header(req, GUEST_TOKEN_HEADER), body));
    }),
  );

  router.post(
    "/me/messages",
    guestbookTokenLimiter,
    route("GuestbookController.POST /me/messages", "Failed to send your message", async (req, cr) => {
      const body = validateMessageBody(req.body);
      return cr.ok<GuestbookPostedDto>(await svc.postMessage(header(req, GUEST_TOKEN_HEADER), body));
    }),
  );

  router.get(
    "/wall",
    route("GuestbookController.GET /wall", "Failed to load the wall", async (req, cr) =>
      cr.ok<GuestbookWallDto>(await svc.wall(header(req, WALL_KEY_HEADER))),
    ),
  );

  return router;
}
