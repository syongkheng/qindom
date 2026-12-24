import { RequestHandler } from "express";
import { RestRequestLogger } from "./RestRequestLogger.js";
import { RequestHeaderFilter } from "./RequestHeaderFilter.js";
import { RequestApiKeyFilter } from "./ApiKeyFilter.js";
import { MandatoryTokenFilter } from "./TokenFilter.js";
import {
  guestbookAdminFailureLimiter,
  guestbookAdminUserLimiter,
  guestbookIpLimiter,
  houseViewLimiter,
} from "./RateLimiter.js";

/** The middleware chains route groups are mounted with in app.ts. Every chain starts with RestRequestLogger. */
export const mw = {
  pub: [RestRequestLogger],
  std: [RestRequestLogger, RequestHeaderFilter],
  auth: [RestRequestLogger, RequestHeaderFilter, MandatoryTokenFilter],
  ssKey: [RestRequestLogger, RequestHeaderFilter, RequestApiKeyFilter("ss")],
  // Public read of one shared house by its unguessable token: no auth, per-IP rate limit.
  housePublic: [RestRequestLogger, houseViewLimiter],
  contactPublic: [RestRequestLogger, RequestHeaderFilter],
  // Guests and the wall: no account; venue-sized IP limit (the global limiter skips these paths).
  guestbook: [RestRequestLogger, guestbookIpLimiter, RequestHeaderFilter],
  // Guestbook owners: `auth` with its own limits instead of the global one.
  guestbookAdmin: [
    RestRequestLogger,
    guestbookAdminFailureLimiter,
    RequestHeaderFilter,
    MandatoryTokenFilter,
    guestbookAdminUserLimiter,
  ],
} satisfies Record<string, RequestHandler[]>;
