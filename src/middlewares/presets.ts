import { RequestHandler } from "express";
import { RestRequestLogger } from "./RestRequestLogger.js";
import { RequestHeaderFilter } from "./RequestHeaderFilter.js";
import { RequestApiKeyFilter } from "./ApiKeyFilter.js";
import { MandatoryTokenFilter } from "./TokenFilter.js";
import { coupleSiteLimiter, houseViewLimiter } from "./RateLimiter.js";

/** The middleware chains route groups are mounted with in app.ts. Every chain starts with RestRequestLogger. */
export const mw = {
  pub: [RestRequestLogger],
  std: [RestRequestLogger, RequestHeaderFilter],
  auth: [RestRequestLogger, RequestHeaderFilter, MandatoryTokenFilter],
  ssKey: [RestRequestLogger, RequestHeaderFilter, RequestApiKeyFilter("ss")],
  // Public read of one shared house by its unguessable token: no auth, per-IP rate limit.
  housePublic: [RestRequestLogger, houseViewLimiter],
  // Public Twofold sites: no token filter (public routes never read `req.user`, and the filter would 403
  // a logged-in couple's own site view on CSRF).
  coupleSitePublic: [RestRequestLogger, RequestHeaderFilter, coupleSiteLimiter],
  contactPublic: [RestRequestLogger, RequestHeaderFilter],
} satisfies Record<string, RequestHandler[]>;
