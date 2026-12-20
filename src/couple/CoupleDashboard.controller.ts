import { NextFunction, Request, Response, Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { Systems } from "../constants/Systems.js";
import { getUser, route } from "../utils/RequestUtilities.js";
import createCoupleAdminController from "./CoupleAdmin.controller.js";
import { createCoupleServices } from "./Couple.services.js";
import {
  CoupleAnalyticsDto,
  CoupleDeletedDto,
  CoupleGuestDto,
  CoupleGuestImportDto,
  CoupleGuestListDto,
  CoupleGuestSummaryDto,
  CoupleOrderDto,
  CoupleReconciliationDto,
  CoupleSeatingPlanDto,
  CoupleSiteDto,
  CoupleSlugAvailabilityDto,
  CoupleStationCreatedDto,
  CoupleStationDto,
  CoupleWeddingDto,
} from "./Couple.types.js";
import {
  parseAnalyticsDays,
  validateAngbaoBody,
  validateAngbaoCountedBody,
  validateCheckInBody,
  validateGuestBody,
  validateGuestBulkDeleteBody,
  validateGuestImportBody,
  validateGuestUpdateBody,
  validateOrderBody,
  validateSeatingUpdateBody,
  validateSlugQuery,
  validateStationBody,
  validateStationUpdateBody,
  validateUuidParam,
  validateWeddingCreateBody,
  validateWeddingDeleteBody,
  validateWeddingUpdateBody,
} from "./Couple.validator.js";

/** Only Twofold accounts (JWT `system` = couple) may use the couple dashboard; fndom tokens get a 403. */
function requireCoupleAccount(req: Request, _res: Response, next: NextFunction): void {
  try {
    if (getUser(req).system !== Systems.COUPLE)
      throw new Exceptions.ForbiddenAccess("Sign in with your Twofold account");
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * The couple dashboard, mounted at /couple under `mw.auth`. `/admin` comes first because the owner is
 * not a Twofold account; everything after it passes the couple guard.
 */
export default function createCoupleDashboardController(db: KnexSqlUtilities): Router {
  const router = Router();
  const svc = createCoupleServices(db);
  const weddingId = (req: Request) => validateUuidParam(req.params.weddingId, "weddingId");
  const guestId = (req: Request) => validateUuidParam(req.params.guestId, "guestId");
  const stationId = (req: Request) => validateUuidParam(req.params.stationId, "stationId");

  router.use("/admin", createCoupleAdminController(svc.orders));
  router.use(requireCoupleAccount);

  // ── Weddings ──────────────────────────────────────────────────────────────
  router.get(
    "/weddings",
    route("CoupleDashboardController.GET /weddings", "Failed to load weddings", async (req, cr) =>
      cr.ok<CoupleWeddingDto[]>(await svc.weddings.list(getUser(req).id)),
    ),
  );

  router.post(
    "/weddings",
    route("CoupleDashboardController.POST /weddings", "Failed to create wedding", async (req, cr) => {
      const body = validateWeddingCreateBody(req.body);
      return cr.ok<CoupleWeddingDto>(await svc.weddings.create(getUser(req).id, body));
    }),
  );

  router.get(
    "/slug-availability",
    route("CoupleDashboardController.GET /slug-availability", "Failed to check slug", async (req, cr) =>
      cr.ok<CoupleSlugAvailabilityDto>(await svc.weddings.slugAvailability(validateSlugQuery(req.query.slug))),
    ),
  );

  router.get(
    "/weddings/:weddingId",
    route("CoupleDashboardController.GET /weddings/:weddingId", "Failed to load wedding", async (req, cr) =>
      cr.ok<CoupleWeddingDto>(await svc.weddings.get(getUser(req).id, weddingId(req))),
    ),
  );

  router.post(
    "/weddings/:weddingId/update",
    route("CoupleDashboardController.POST /weddings/:weddingId/update", "Failed to update wedding", async (req, cr) => {
      const id = weddingId(req);
      const body = validateWeddingUpdateBody(req.body);
      return cr.ok<CoupleWeddingDto>(await svc.weddings.update(getUser(req).id, id, body));
    }),
  );

  router.post(
    "/weddings/:weddingId/delete",
    route("CoupleDashboardController.POST /weddings/:weddingId/delete", "Failed to delete wedding", async (req, cr) => {
      const id = weddingId(req);
      const { confirmSlug } = validateWeddingDeleteBody(req.body);
      return cr.ok<CoupleDeletedDto>(await svc.weddings.delete(getUser(req).id, id, confirmSlug));
    }),
  );

  router.get(
    "/weddings/:weddingId/site-preview",
    route("CoupleDashboardController.GET /site-preview", "Failed to load preview", async (req, cr) =>
      cr.ok<CoupleSiteDto>(await svc.weddings.sitePreview(getUser(req).id, weddingId(req))),
    ),
  );

  // ── Guests ────────────────────────────────────────────────────────────────
  router.get(
    "/weddings/:weddingId/guests",
    route("CoupleDashboardController.GET /guests", "Failed to load guests", async (req, cr) =>
      cr.ok<CoupleGuestListDto>(await svc.guests.list(getUser(req).id, weddingId(req))),
    ),
  );

  router.get(
    "/weddings/:weddingId/guests/summary",
    route("CoupleDashboardController.GET /guests/summary", "Failed to load guest summary", async (req, cr) =>
      cr.ok<CoupleGuestSummaryDto>(await svc.guests.summary(getUser(req).id, weddingId(req))),
    ),
  );

  router.post(
    "/weddings/:weddingId/guests",
    route("CoupleDashboardController.POST /guests", "Failed to add guest", async (req, cr) => {
      const id = weddingId(req);
      const body = validateGuestBody(req.body);
      return cr.ok<CoupleGuestDto>(await svc.guests.create(getUser(req).id, id, body));
    }),
  );

  router.post(
    "/weddings/:weddingId/guests/import",
    route("CoupleDashboardController.POST /guests/import", "Failed to import guests", async (req, cr) => {
      const id = weddingId(req);
      const { guests } = validateGuestImportBody(req.body);
      return cr.ok<CoupleGuestImportDto>(await svc.guests.importGuests(getUser(req).id, id, guests));
    }),
  );

  router.post(
    "/weddings/:weddingId/guests/delete",
    route("CoupleDashboardController.POST /guests/delete", "Failed to delete guests", async (req, cr) => {
      const id = weddingId(req);
      const { guestIds } = validateGuestBulkDeleteBody(req.body);
      return cr.ok<CoupleDeletedDto>(await svc.guests.bulkDelete(getUser(req).id, id, guestIds));
    }),
  );

  router.post(
    "/weddings/:weddingId/guests/:guestId/update",
    route("CoupleDashboardController.POST /guests/:guestId/update", "Failed to update guest", async (req, cr) => {
      const id = weddingId(req);
      const guest = guestId(req);
      const body = validateGuestUpdateBody(req.body);
      return cr.ok<CoupleGuestDto>(await svc.guests.update(getUser(req).id, id, guest, body));
    }),
  );

  router.post(
    "/weddings/:weddingId/guests/:guestId/delete",
    route("CoupleDashboardController.POST /guests/:guestId/delete", "Failed to delete guest", async (req, cr) =>
      cr.ok<CoupleDeletedDto>(await svc.guests.delete(getUser(req).id, weddingId(req), guestId(req))),
    ),
  );

  // ── Seating ───────────────────────────────────────────────────────────────
  router.get(
    "/weddings/:weddingId/seating",
    route("CoupleDashboardController.GET /seating", "Failed to load seating", async (req, cr) =>
      cr.ok<CoupleSeatingPlanDto>(await svc.seating.plan(getUser(req).id, weddingId(req))),
    ),
  );

  router.post(
    "/weddings/:weddingId/seating/update",
    route("CoupleDashboardController.POST /seating/update", "Failed to save seating", async (req, cr) => {
      const id = weddingId(req);
      const body = validateSeatingUpdateBody(req.body);
      return cr.ok<CoupleSeatingPlanDto>(await svc.seating.update(getUser(req).id, id, body));
    }),
  );

  // ── Analytics ─────────────────────────────────────────────────────────────
  router.get(
    "/weddings/:weddingId/analytics",
    route("CoupleDashboardController.GET /analytics", "Failed to load analytics", async (req, cr) =>
      cr.ok<CoupleAnalyticsDto>(
        await svc.analytics.report(getUser(req).id, weddingId(req), parseAnalyticsDays(req.query.days)),
      ),
    ),
  );

  // ── Orders ────────────────────────────────────────────────────────────────
  router.get(
    "/weddings/:weddingId/orders",
    route("CoupleDashboardController.GET /orders", "Failed to load orders", async (req, cr) =>
      cr.ok<CoupleOrderDto[]>(await svc.orders.list(getUser(req).id, weddingId(req))),
    ),
  );

  router.post(
    "/weddings/:weddingId/orders",
    route("CoupleDashboardController.POST /orders", "Failed to place order", async (req, cr) => {
      const id = weddingId(req);
      const body = validateOrderBody(req.body);
      return cr.ok<CoupleOrderDto>(await svc.orders.create(getUser(req).id, id, body));
    }),
  );

  router.post(
    "/weddings/:weddingId/orders/:orderId/cancel",
    route("CoupleDashboardController.POST /orders/:orderId/cancel", "Failed to cancel order", async (req, cr) => {
      const id = weddingId(req);
      const orderId = validateUuidParam(req.params.orderId, "orderId");
      return cr.ok<CoupleOrderDto>(await svc.orders.cancel(getUser(req).id, id, orderId));
    }),
  );

  // ── Big Day: stations, check-in, angbao ───────────────────────────────────
  router.get(
    "/weddings/:weddingId/stations",
    route("CoupleDashboardController.GET /stations", "Failed to load stations", async (req, cr) =>
      cr.ok<CoupleStationDto[]>(await svc.bigDay.listStations(getUser(req).id, weddingId(req))),
    ),
  );

  router.post(
    "/weddings/:weddingId/stations",
    route("CoupleDashboardController.POST /stations", "Failed to create station", async (req, cr) => {
      const id = weddingId(req);
      const body = validateStationBody(req.body);
      return cr.ok<CoupleStationCreatedDto>(await svc.bigDay.createStation(getUser(req).id, id, body));
    }),
  );

  router.post(
    "/weddings/:weddingId/stations/:stationId/update",
    route("CoupleDashboardController.POST /stations/:stationId/update", "Failed to update station", async (req, cr) => {
      const id = weddingId(req);
      const station = stationId(req);
      const body = validateStationUpdateBody(req.body);
      return cr.ok<CoupleStationDto>(await svc.bigDay.updateStation(getUser(req).id, id, station, body));
    }),
  );

  router.post(
    "/weddings/:weddingId/stations/:stationId/rotate",
    route("CoupleDashboardController.POST /stations/:stationId/rotate", "Failed to rotate station", async (req, cr) =>
      cr.ok<CoupleStationCreatedDto>(await svc.bigDay.rotateStation(getUser(req).id, weddingId(req), stationId(req))),
    ),
  );

  router.post(
    "/weddings/:weddingId/stations/:stationId/revoke",
    route("CoupleDashboardController.POST /stations/:stationId/revoke", "Failed to revoke station", async (req, cr) =>
      cr.ok<CoupleDeletedDto>(await svc.bigDay.revokeStation(getUser(req).id, weddingId(req), stationId(req))),
    ),
  );

  router.post(
    "/weddings/:weddingId/guests/:guestId/check-in",
    route("CoupleDashboardController.POST /guests/:guestId/check-in", "Failed to check in", async (req, cr) => {
      const id = weddingId(req);
      const guest = guestId(req);
      const body = validateCheckInBody(req.body);
      return cr.ok<CoupleGuestDto>(await svc.bigDay.checkIn(getUser(req).id, id, guest, body));
    }),
  );

  router.post(
    "/weddings/:weddingId/guests/:guestId/angbao",
    route("CoupleDashboardController.POST /guests/:guestId/angbao", "Failed to record angbao", async (req, cr) => {
      const id = weddingId(req);
      const guest = guestId(req);
      const body = validateAngbaoBody(req.body);
      return cr.ok<CoupleGuestDto>(await svc.bigDay.recordAngbao(getUser(req).id, id, guest, body));
    }),
  );

  router.get(
    "/weddings/:weddingId/angbao/reconciliation",
    route("CoupleDashboardController.GET /angbao/reconciliation", "Failed to load reconciliation", async (req, cr) =>
      cr.ok<CoupleReconciliationDto>(await svc.bigDay.reconciliation(getUser(req).id, weddingId(req))),
    ),
  );

  router.post(
    "/weddings/:weddingId/angbao/counted",
    route("CoupleDashboardController.POST /angbao/counted", "Failed to save counted amounts", async (req, cr) => {
      const id = weddingId(req);
      const body = validateAngbaoCountedBody(req.body);
      return cr.ok<CoupleReconciliationDto>(await svc.bigDay.setCounted(getUser(req).id, id, body));
    }),
  );

  return router;
}
