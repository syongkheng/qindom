import express, { Application, RequestHandler, Router } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import KnexSqlUtilities from "./utils/KnexSqlUtilities.js";
import { IS_PRD } from "./config/env.js";
import { createCorsOptions } from "./config/cors.js";
import { globalLimiter } from "./middlewares/RateLimiter.js";
import { RestRequestLogger } from "./middlewares/RestRequestLogger.js";
import { markUnmatched } from "./middlewares/UnmatchedPath.js";
import { mw } from "./middlewares/presets.js";
import { ErrorHandler } from "./middlewares/ErrorHandler.js";
import { Exceptions } from "./exceptions/AppExceptions.js";
import { ControllerResponse } from "./models/responses/ControllerResponse.js";
import { CameraService } from "./camera/Camera.service.js";

// Controllers
import createConnectivityController from "./connectivity/Connectivity.controller.js";
import createAnalyticsController from "./analytics/Analytics.controller.js";
import createLtaController from "./lta/Lta.controller.js";
import createAuthController from "./auth/Auth.controller.js";
import createProfileController from "./profile/Profile.controller.js";
import createHouseLayoutController from "./house/HouseLayout.controller.js";
import { createHouseShareController, createHouseShareViewController } from "./house/HouseShare.controller.js";
import createApplePayController from "./applepay/ApplePay.controller.js";
import createTgBotController from "./tgbot/TgBot.controller.js";
import createSsApplePayControllerV2 from "./siri-shortcut/ApplePay.v2.controller.js";
import createSsApiKeyController from "./ss-api-key/SsApiKey.controller.js";
import createWeddingController from "./wedding/Wedding.controller.js";
import createCameraController from "./camera/Camera.controller.js";
import createContactController from "./contact/Contact.controller.js";
import createDebugController from "./debug/Debug.controller.js";
import createGuestbookController from "./guestbook/Guestbook.controller.js";
import createGuestbookAdminController from "./guestbook/GuestbookAdmin.controller.js";
import createDomainController from "./domain/Domain.controller.js";
import { GuestbookRelay } from "./guestbook/Guestbook.relay.js";
import { isGuestbookPath, GUESTBOOK_BODY_LIMIT } from "./guestbook/Guestbook.constants.js";

const BODY_LIMIT = "5mb";
const URLENCODED_PARAMETER_LIMIT = 5000;
const HSTS_VALUE = "max-age=31536000; includeSubDomains";
const ROUTE_NOT_FOUND_MESSAGE = "Route not found";

export type RouteEntry = [prefix: string, preset: RequestHandler[], router: Router];

export interface AppDependencies {
  db: KnexSqlUtilities;
  cameraService: CameraService;
  /** The guestbook room, shared with its WebSockets (index.ts). */
  guestbookRelay?: GuestbookRelay;
  /** From `ALLOWED_ORIGINS`; index.ts passes the same list to the camera WebSocket origin check. */
  allowedOrigins: readonly string[];
}

export interface AppOptions {
  /** Prod switches (HSTS, login on `/debug`); injectable so tests cover both states. */
  isPrd?: boolean;
}

/** The route table: `[prefix, preset, router]`, mounted in this order. Presets live only in `middlewares/presets.ts`. */
export function createRoutes(
  db: KnexSqlUtilities,
  cameraService: CameraService,
  isPrd = IS_PRD,
  guestbookRelay = new GuestbookRelay(),
): RouteEntry[] {
  return [
    ["/connectivity", mw.std, createConnectivityController(db)],
    ["/analytics", mw.std, createAnalyticsController(db)], // /collect, /report, /systems, /admin/*
    ["/lta", mw.std, createLtaController(db)],
    ["/auth", mw.std, createAuthController(db, undefined, { camera: cameraService, guestbooks: guestbookRelay })],
    ["/pfp", mw.auth, createProfileController(db)],
    ["/house-layout", mw.auth, createHouseLayoutController(db)],
    ["/house/share", mw.auth, createHouseShareController(db)],
    ["/house/view", mw.housePublic, createHouseShareViewController(db)],
    ["/applepay", mw.auth, createApplePayController(db)],
    ["/img/admin", mw.auth, createTgBotController(db)],
    ["/v2/ss", mw.ssKey, createSsApplePayControllerV2(db)],
    ["/ss-key", mw.auth, createSsApiKeyController(db)],
    ["/wedding", mw.std, createWeddingController(db)],
    ["/camera", mw.std, createCameraController(cameraService)], // auth per route
    // fndom contact form (relayed to Telegram)
    ["/contact", mw.contactPublic, createContactController(db)],
    // Owners first, so /guestbook/admin never falls into the public router
    ["/guestbook/admin", mw.guestbookAdmin, createGuestbookAdminController(db, guestbookRelay)],
    ["/guestbook", mw.guestbook, createGuestbookController(db, guestbookRelay)],
    ["/domains", mw.auth, createDomainController()], // OWNER + step-up, checked in the controller
    // Open in dev for curl testing; prd requires login (+ SYSTEM_R5, checked in the controller)
    ["/debug", isPrd ? mw.auth : mw.std, createDebugController(isPrd)],
  ];
}

/** Guestbook bodies are tiny, so they are capped before anything large is read, signed in or not. */
function guestbookBodyLimit(): RequestHandler {
  const json = express.json({ limit: GUESTBOOK_BODY_LIMIT });
  const urlencoded = express.urlencoded({ limit: GUESTBOOK_BODY_LIMIT, extended: false });
  return (req, res, next) => {
    if (!isGuestbookPath(req.path)) return next();
    json(req, res, (err) => (err ? next(err) : urlencoded(req, res, next)));
  };
}

function securityHeaders(isPrd: boolean): RequestHandler {
  return (_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (isPrd) res.setHeader("Strict-Transport-Security", HSTS_VALUE);
    next();
  };
}

/**
 * Unmatched routes (user decision G2): the registry `NotFound` body like every other 404
 * (`status` "EntityNotFoundException", `data.code` "entity_not_found") instead of Express's HTML page.
 */
const notFound: RequestHandler = (req, res) => {
  res.locals.unmatched = true; // the request log doesn't keep these
  const err = new Exceptions.NotFound(ROUTE_NOT_FOUND_MESSAGE);
  new ControllerResponse(req, res).result(err.httpStatus, err.name, err.toResponseMessage());
};

/**
 * The Express app, without listening: request logger → CORS → security headers → global limiter → cookies/body parsers →
 * route table → JSON 404 → ErrorHandler. index.ts listens and attaches the camera WebSockets.
 */
export function createApp(deps: AppDependencies, { isPrd = IS_PRD }: AppOptions = {}): Application {
  const app = express();
  app.disable("x-powered-by");
  // Express's weak ETag format (W/"len-hash") fingerprints the framework; responses are uncached JSON anyway.
  app.set("etag", false);

  const routes = createRoutes(deps.db, deps.cameraService, isPrd, deps.guestbookRelay);

  // Before everything, so refusals by CORS, the limiter and the body parsers are logged too.
  app.use(RestRequestLogger);
  app.use(markUnmatched(routes));
  // CORS next, so preflight OPTIONS requests are answered (204) before the rate limiter.
  app.use(cors(createCorsOptions(deps.allowedOrigins)));
  app.use(securityHeaders(isPrd));
  // cookies before the limiter: it reads the session to choose a bucket
  app.use(cookieParser());
  app.use(globalLimiter);
  app.use(guestbookBodyLimit());
  app.use(express.json({ limit: BODY_LIMIT }));
  app.use(express.urlencoded({ limit: BODY_LIMIT, extended: true, parameterLimit: URLENCODED_PARAMETER_LIMIT }));

  for (const [prefix, preset, router] of routes) {
    app.use(prefix, preset, router);
  }

  app.use(notFound);

  // Must stay last — replaces Express's default handler, which leaks stack traces
  app.use(ErrorHandler);
  return app;
}
