import { Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { route } from "../utils/RequestUtilities.js";
import { coupleInterestLimiter, coupleRsvpLimiter } from "../middlewares/RateLimiter.js";
import createCoupleStationController from "./CoupleStation.controller.js";
import { createCoupleServices } from "./Couple.services.js";
import {
  CoupleInterestDto,
  CoupleInviteDto,
  CouplePassDto,
  CoupleRsvpSubmittedDto,
  CoupleSiteDto,
} from "./Couple.types.js";
import {
  parseDomainParam,
  parseInviteCodeParam,
  parseSlugParam,
  validateInterestBody,
  validateRsvpBody,
} from "./Couple.validator.js";

/** Public couple sites (no login, mounted at /couple-site under `mw.coupleSitePublic`). */
export default function createCoupleSiteController(db: KnexSqlUtilities): Router {
  const router = Router();
  const svc = createCoupleServices(db);

  router.use("/station", createCoupleStationController(svc.bigDay));

  router.get(
    "/sites/by-domain/:host",
    route("CoupleSiteController.GET /sites/by-domain/:host", "Failed to load site", async (req, cr) =>
      cr.ok<CoupleSiteDto>(await svc.weddings.publicSiteByDomain(parseDomainParam(req.params.host))),
    ),
  );

  router.get(
    "/sites/:slug",
    route("CoupleSiteController.GET /sites/:slug", "Failed to load site", async (req, cr) =>
      cr.ok<CoupleSiteDto>(await svc.weddings.publicSite(parseSlugParam(req.params.slug))),
    ),
  );

  router.get(
    "/sites/:slug/invites/:code",
    route("CoupleSiteController.GET /sites/:slug/invites/:code", "Failed to load invite", async (req, cr) =>
      cr.ok<CoupleInviteDto>(
        await svc.guests.invite(parseSlugParam(req.params.slug), parseInviteCodeParam(req.params.code)),
      ),
    ),
  );

  router.get(
    "/sites/:slug/passes/:code",
    route("CoupleSiteController.GET /sites/:slug/passes/:code", "Failed to load pass", async (req, cr) =>
      cr.ok<CouplePassDto>(
        await svc.guests.pass(parseSlugParam(req.params.slug), parseInviteCodeParam(req.params.code)),
      ),
    ),
  );

  router.post(
    "/sites/:slug/rsvp",
    coupleRsvpLimiter,
    route("CoupleSiteController.POST /sites/:slug/rsvp", "Failed to send RSVP", async (req, cr) => {
      const body = validateRsvpBody(req.body);
      return cr.ok<CoupleRsvpSubmittedDto>(await svc.guests.submitRsvp(parseSlugParam(req.params.slug), body));
    }),
  );

  router.post(
    "/interest",
    coupleInterestLimiter,
    route("CoupleSiteController.POST /interest", "Failed to register interest", async (req, cr) =>
      cr.ok<CoupleInterestDto>(await svc.orders.registerInterest(validateInterestBody(req.body))),
    ),
  );

  return router;
}
