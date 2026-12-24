import type { IncomingMessage } from "node:http";
import { Request, Response } from "express";
import rateLimit, { ipKeyGenerator, Options } from "express-rate-limit";
import { Time } from "../constants/Time.js";
import { sha256Hex } from "../utils/HashUtilities.js";

/**
 * Key limiters by the real client IP. nginx sets X-Real-IP to $remote_addr, so
 * req.ip would otherwise be nginx's address and every client would share one bucket.
 * ipKeyGenerator collapses IPv6 to its /56 so rotating addresses can't dodge limits.
 * (Display IPs use `clientIp()` in utils/RequestUtilities.ts; this is a bucket key, not a display value.)
 */
const clientIpKey = (req: IncomingMessage) =>
  ipKeyGenerator(String(req.headers["x-real-ip"] || req.socket.remoteAddress || ""));

/** Minimum HTTP status counted as a failure by `skipSuccessfulRequests` limiters. */
const MIN_FAILED_STATUS = 400;

/**
 * Marks a request as a failed attempt for `skipSuccessfulRequests` limiters even though it answers
 * 200 (e.g. `POST /auth/password/validate` → `{ isValid: false }`).
 */
export function countAsFailedAttempt(res: Response): void {
  res.locals.failedAttempt = true;
}

const isSuccessfulRequest = (_req: Request, res: Response) =>
  res.statusCode < MIN_FAILED_STATUS && res.locals.failedAttempt !== true;

const isNotFlagged = (_req: Request, res: Response) => res.locals.failedAttempt !== true;

interface LimiterConfig {
  windowMs: number;
  /** Requests allowed per key per window. */
  limit: number;
  /** `data.message` of the 429 envelope. */
  message: string;
  /** Count only failed requests (status >= 400, or flagged with `countAsFailedAttempt`). */
  skipSuccessfulRequests?: boolean;
  /** Count only requests flagged with `countAsFailedAttempt`, whatever the status (implies `skipSuccessfulRequests`). */
  onlyFlagged?: boolean;
  keyGenerator?: Options["keyGenerator"];
}

export const TOO_MANY_REQUESTS = 429;
const TOO_MANY_REQUESTS_STATUS = "TooManyRequestsException";
const TOO_MANY_REQUESTS_CODE = "too_many_requests";

/**
 * Every limiter, per-IP unless told otherwise. A 429 is the usual envelope
 * (`{ code: 429, status: "TooManyRequestsException", data: { code: "too_many_requests", message } }`)
 * plus `Retry-After`; no `RateLimit-*` headers (they reveal the library and the quotas).
 */
const limiter = ({
  windowMs,
  limit,
  message,
  skipSuccessfulRequests = false,
  onlyFlagged = false,
  keyGenerator = clientIpKey,
}: LimiterConfig) =>
  rateLimit({
    windowMs,
    limit,
    skipSuccessfulRequests: skipSuccessfulRequests || onlyFlagged,
    requestWasSuccessful: onlyFlagged ? isNotFlagged : isSuccessfulRequest,
    keyGenerator,
    standardHeaders: false,
    legacyHeaders: false,
    handler: (req, res) => {
      const resetTime = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
      const retryAfterS = resetTime
        ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / Time.SECOND_MS))
        : undefined;
      if (retryAfterS) res.setHeader("Retry-After", String(retryAfterS));
      res.status(TOO_MANY_REQUESTS).json({
        code: TOO_MANY_REQUESTS,
        status: TOO_MANY_REQUESTS_STATUS,
        data: { code: TOO_MANY_REQUESTS_CODE, message },
      });
    },
  });

/** Global fallback, all routes. */
export const globalLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 100,
  message: "Too many requests. Please slow down.",
});

/** POST /auth/login */
export const loginLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 10,
  message: "Too many login attempts. Please try again in 15 minutes.",
});

/** POST /auth/preflight: tells the login form whether an email has an account, so it is capped per IP. */
export const preflightLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 30,
  message: "Too many requests. Please try again in 15 minutes.",
});

/**
 * POST /auth/password/validate and /auth/password/update (one shared bucket, after MandatoryTokenFilter):
 * 10 wrong passwords per user per 15 min, so a stolen session can't brute-force the account password.
 * Only failures count (a wrong password on validate is flagged with `countAsFailedAttempt`).
 */
export const passwordCheckLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req: Request) => `password-check-user:${req.user?.id ?? "none"}`,
  message: "Too many password attempts. Please try again in 15 minutes.",
});

/** POST /auth/register */
export const registerLimiter = limiter({
  windowMs: Time.HOUR_MS,
  limit: 5,
  message: "Too many registration attempts. Please try again in an hour.",
});

/** POST /auth/verify-email */
export const verifyEmailLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 10,
  message: "Too many verification attempts. Please try again in 15 minutes.",
});

/** POST /auth/resend-verify */
export const resendVerifyLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 3,
  message: "Too many resend requests. Please try again in 15 minutes.",
});

/** GET|POST /auth/admin/*, /analytics/admin/* */
export const adminLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 60,
  message: "Too many admin requests. Please slow down.",
});

/** POST /wedding/rsvp: each submission sends up to 11 emails (submitter + 10 guests). */
export const weddingRsvpLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 10,
  message: "Too many RSVP submissions. Please try again in 15 minutes.",
});

/** GET /house/view/:token: public shared-house read. */
export const houseViewLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 60,
  message: "Too many requests. Please slow down.",
});

/** POST /analytics/collect: public ingest; page views + a few interaction events per visitor. */
export const analyticsLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 120,
  message: "Too many analytics events. Please slow down.",
});

/** POST /camera/device/register: phones register on launch and after their device is removed. */
export const cameraRegisterLimiter = limiter({
  windowMs: Time.HOUR_MS,
  limit: 30,
  message: "Too many device registrations. Please try again later.",
});

/** POST /camera/device/claim: only failed (wrong/expired) codes count. Per IP… */
export const cameraClaimIpLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 10,
  skipSuccessfulRequests: true,
  message: "Too many pairing attempts. Please try again in 15 minutes.",
});

/** …and per logged-in user (runs after MandatoryTokenFilter), so rotating IPs doesn't help. */
export const cameraClaimUserLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 5,
  skipSuccessfulRequests: true,
  keyGenerator: (req: Request) => `camera-claim-user:${req.user?.id ?? "none"}`,
  message: "Too many pairing attempts. Please try again in 15 minutes.",
});

/** POST /analytics/report: private dashboard reads (viewer key). */
export const analyticsReportLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 30,
  message: "Too many report requests. Please slow down.",
});

/** POST /contact/message: fndom privacy-page contact form, relayed to Telegram. */
export const contactLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 3,
  message: "Too many messages. Please try again in 15 minutes.",
});

/** Header carrying an usher station's token (never in a path, so it never reaches the request log). */
export const STATION_TOKEN_HEADER = "x-station-token";

/** All of `/couple-site` (public Twofold sites, RSVP, usher stations). */
export const coupleSiteLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 120,
  message: "Too many requests. Please slow down.",
});

/** POST /couple-site/sites/:slug/rsvp: anyone can overwrite a reply, so submissions are capped per IP. */
export const coupleRsvpLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 20,
  message: "Too many RSVP submissions. Please try again in 15 minutes.",
});

/** POST /couple-site/interest: every new row sends a Telegram notice to the owner. */
export const coupleInterestLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 5,
  message: "Too many requests. Please try again in 15 minutes.",
});

/** /couple-site/station/*: per station token (hashed), so one busy station can't starve another. */
export const coupleStationLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 300,
  keyGenerator: (req: Request) => `couple-station:${sha256Hex(String(req.headers[STATION_TOKEN_HEADER] ?? ""))}`,
  message: "Too many requests. Please slow down.",
});

/**
 * /couple-site/station/*: only token failures (missing, unknown or revoked, flagged by the station auth
 * middleware) per IP, so tokens can't be guessed. Other 4xx (a mis-scanned QR, a bad count) don't count:
 * every usher at a venue shares one IP.
 */
export const coupleStationAuthLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 20,
  onlyFlagged: true,
  message: "Too many failed attempts. Please try again in 15 minutes.",
});

// ── Raw WebSocket upgrades ───────────────────────────────────────────────────

/**
 * Per-IP counter for raw HTTP upgrades, which never pass through Express (so express-rate-limit can't
 * see them). Fixed window, same key as the Express limiters (X-Real-IP, IPv6 /56). Synchronous and
 * timer-free: expired buckets are swept at most once per window. `allow(req)` counts the attempt and
 * says whether it is within the limit.
 */
export interface UpgradeLimiter {
  allow(req: IncomingMessage): boolean;
}

export function createUpgradeLimiter({
  windowMs,
  limit,
  now = Date.now,
}: {
  windowMs: number;
  limit: number;
  now?: () => number;
}): UpgradeLimiter {
  const buckets = new Map<string, { hits: number; resetAt: number }>();
  let nextSweepAt = now() + windowMs;

  return {
    allow(req) {
      const time = now();
      if (time >= nextSweepAt) {
        for (const [key, bucket] of buckets) if (bucket.resetAt <= time) buckets.delete(key);
        nextSweepAt = time + windowMs;
      }
      const key = clientIpKey(req);
      let bucket = buckets.get(key);
      if (!bucket || bucket.resetAt <= time) {
        bucket = { hits: 0, resetAt: time + windowMs };
        buckets.set(key, bucket);
      }
      bucket.hits++;
      return bucket.hits <= limit;
    },
  };
}

/** `/camera/ws/phone` upgrades per IP (user decision C3): each one costs a device-token DB lookup. */
export const CAMERA_PHONE_UPGRADE_LIMIT = 60;
export const CAMERA_PHONE_UPGRADE_WINDOW_MS = 15 * Time.MINUTE_MS;
