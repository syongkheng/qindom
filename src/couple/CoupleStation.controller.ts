import { NextFunction, Request, Response, Router } from "express";
import { Exceptions } from "../exceptions/AppExceptions.js";
import {
  countAsFailedAttempt,
  coupleStationAuthLimiter,
  coupleStationLimiter,
  STATION_TOKEN_HEADER,
} from "../middlewares/RateLimiter.js";
import { route } from "../utils/RequestUtilities.js";
import { CoupleBigDayService, StationContext } from "./CoupleBigDay.service.js";
import { StationGuestDto, StationGuestListDto, StationSessionDto } from "./Couple.types.js";
import {
  parseInviteCodeParam,
  validateCheckInBody,
  validateStationAngbaoBody,
  validateUuidParam,
  validateWalkInBody,
} from "./Couple.validator.js";

type StationRequest = Request & { station?: StationContext };

/** Ushers' no-login endpoints, mounted at `/couple-site/station`. The `x-station-token` header is the credential. */
export default function createCoupleStationController(bigDay: CoupleBigDayService): Router {
  const router = Router();

  router.use(
    coupleStationAuthLimiter,
    coupleStationLimiter,
    async (req: StationRequest, res: Response, next: NextFunction) => {
      try {
        req.station = await bigDay.authenticate(req.get(STATION_TOKEN_HEADER));
        next();
      } catch (err) {
        // Only a missing/unknown/revoked token (403 forbidden_access) feeds the guessing limiter, not a locked feature.
        if (err instanceof Exceptions.ForbiddenAccess) countAsFailedAttempt(res);
        next(err);
      }
    },
  );
  const ctx = (req: StationRequest) => req.station as StationContext;

  router.get(
    "/session",
    route<StationRequest>("CoupleStationController.GET /session", "Failed to load session", async (req, cr) =>
      cr.ok<StationSessionDto>(bigDay.session(ctx(req))),
    ),
  );

  router.get(
    "/guests",
    route<StationRequest>("CoupleStationController.GET /guests", "Failed to load guests", async (req, cr) =>
      cr.ok<StationGuestListDto>(await bigDay.stationGuests(ctx(req))),
    ),
  );

  router.get(
    "/passes/:code",
    route<StationRequest>("CoupleStationController.GET /passes/:code", "Failed to load pass", async (req, cr) =>
      cr.ok<StationGuestDto>(await bigDay.stationPass(ctx(req), parseInviteCodeParam(req.params.code))),
    ),
  );

  router.post(
    "/guests/:guestId/check-in",
    route<StationRequest>(
      "CoupleStationController.POST /guests/:guestId/check-in",
      "Failed to check in",
      async (req, cr) => {
        const guest = validateUuidParam(req.params.guestId, "guestId");
        const body = validateCheckInBody(req.body);
        return cr.ok<StationGuestDto>(await bigDay.stationCheckIn(ctx(req), guest, body));
      },
    ),
  );

  router.post(
    "/guests/:guestId/angbao",
    route<StationRequest>(
      "CoupleStationController.POST /guests/:guestId/angbao",
      "Failed to record angbao",
      async (req, cr) => {
        const guest = validateUuidParam(req.params.guestId, "guestId");
        const body = validateStationAngbaoBody(req.body);
        return cr.ok<StationGuestDto>(await bigDay.stationAngbao(ctx(req), guest, body));
      },
    ),
  );

  router.post(
    "/walk-ins",
    route<StationRequest>("CoupleStationController.POST /walk-ins", "Failed to add walk-in", async (req, cr) =>
      cr.ok<StationGuestDto>(await bigDay.walkIn(ctx(req), validateWalkInBody(req.body))),
    ),
  );

  return router;
}
