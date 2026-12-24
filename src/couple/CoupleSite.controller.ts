import { Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { route } from "../utils/RequestUtilities.js";
import { setLogRef } from "../middlewares/RestRequestLogger.js";
import { logger } from "../utils/logging/Logger.js";
import { toMessage } from "../utils/ErrorUtilities.js";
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

  // The slug is the couple's names, so the log line shows it redacted and names the wedding by its
  // public id. A failed lookup only loses the reference; the request itself carries on.
  router.param("slug", (_req, res, next, slug: string) => {
    svc.weddings
      .publicIdBySlug(parseSlugParam(slug))
      .then((id) => id && setLogRef(res, `wedding:${id}`))
      .catch((err) => logger.warn("CoupleSiteController.param slug", `Log reference lookup failed: ${toMessage(err)}`))
      .finally(() => next());
  });

  router.get(
    "/sites/by-domain/:host",
    route("CoupleSiteController.GET /sites/by-domain/:host", "Failed to load site", async (req, cr, res) => {
      const site = await svc.weddings.publicSiteByDomain(parseDomainParam(req.params.host));
      setLogRef(res, `wedding:${site.weddingId}`);
      return cr.ok<CoupleSiteDto>(site);
    }),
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
