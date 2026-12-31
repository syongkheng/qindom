import { RequestHandler } from "express";
import { RequestHeaderFilter } from "./RequestHeaderFilter.js";
import { RequestApiKeyFilter } from "./ApiKeyFilter.js";
import { MandatoryTokenFilter } from "./TokenFilter.js";
import {
  guestbookAdminFailureLimiter,
  guestbookAdminUserLimiter,
  guestbookIpLimiter,
  houseViewLimiter,
} from "./RateLimiter.js";

/** The middleware chains route groups are mounted with in app.ts, after the app-wide RestRequestLogger. */
export const mw = {
  std: [RequestHeaderFilter],
  auth: [RequestHeaderFilter, MandatoryTokenFilter],
  ssKey: [RequestHeaderFilter, RequestApiKeyFilter("ss")],
  // Public read of one shared house by its unguessable token: no auth, per-IP rate limit.
  housePublic: [houseViewLimiter],
  contactPublic: [RequestHeaderFilter],
  // Guests and the wall: no account; venue-sized IP limit (the global limiter skips these paths).
  guestbook: [guestbookIpLimiter, RequestHeaderFilter],
  // Guestbook owners: `auth` with its own limits instead of the global one.
  guestbookAdmin: [guestbookAdminFailureLimiter, RequestHeaderFilter, MandatoryTokenFilter, guestbookAdminUserLimiter],
} satisfies Record<string, RequestHandler[]>;
