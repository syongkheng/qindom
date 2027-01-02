import type { IncomingMessage } from "node:http";
import { Request, Response } from "express";
import rateLimit, { ipKeyGenerator, Options } from "express-rate-limit";
import { Time } from "../constants/Time.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { verifyToken } from "../token/Token.service.js";
import { JWT_COOKIE } from "../utils/AuthCookieUtilities.js";
import { GUEST_TOKEN_HEADER, isGuestbookPath } from "../guestbook/Guestbook.constants.js";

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

interface LimiterConfig {
  windowMs: number;
  /** Requests allowed per key per window. */
  limit: number;
  /** `data.message` of the 429 envelope. */
  message: string;
  /** Count only failed requests (status >= 400, or flagged with `countAsFailedAttempt`). */
  skipSuccessfulRequests?: boolean;
  /** Count only successful requests. */
  skipFailedRequests?: boolean;
  keyGenerator?: Options["keyGenerator"];
  skip?: (req: Request) => boolean;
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
  skipFailedRequests = false,
  keyGenerator = clientIpKey,
  skip,
}: LimiterConfig) =>
  rateLimit({
    windowMs,
    limit,
    skipSuccessfulRequests,
    skipFailedRequests,
    requestWasSuccessful: isSuccessfulRequest,
    keyGenerator,
    ...(skip ? { skip } : {}),
    standardHeaders: false,
    legacyHeaders: false,
    handler: (req, res) => {
      const resetTime = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
      const retryAfterS = resetTime
        ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / Time.SECOND_MS))
        : undefined;
      if (retryAfterS) res.setHeader("Retry-After", String(retryAfterS));
      // for the request's log entry: this answer doesn't go through ControllerResponse
      res.locals.errorCode = TOO_MANY_REQUESTS_CODE;
      res.locals.errorDetail = message;
      res.status(TOO_MANY_REQUESTS).json({
        code: TOO_MANY_REQUESTS,
        status: TOO_MANY_REQUESTS_STATUS,
        data: { code: TOO_MANY_REQUESTS_CODE, message },
      });
    },
  });

/**
 * The user named by a session cookie whose JWT signature and expiry check out, else null. Only for
 * choosing a bucket: it doesn't check revocation, so it never stands in for the auth filters.
 */
function signedSessionUser(req: Request): string | null {
  const token = req.cookies?.[JWT_COOKIE];
  if (typeof token !== "string" || !token) return null;
  try {
    const { username, system } = verifyToken(token);
    return `${username}_${system}`;
  } catch {
    return null;
  }
}

const isSessionCheck = (req: Request) => /^\/auth\/verification\/?$/i.test(req.path);

/**
 * Global fallback for all routes except the guestbook's, which have their own limiters, and a signed-in
 * session check (`sessionCheckLimiter`), so a shared address can't make a signed-in user look signed out.
 */
export const globalLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 100,
  message: "Too many requests. Please slow down.",
  skip: (req) => isGuestbookPath(req.path) || (isSessionCheck(req) && signedSessionUser(req) !== null),
});

/** POST /auth/verification with a signed session, per user (without one, the global limiter counts it). */
export const sessionCheckLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 60,
  skip: (req) => signedSessionUser(req) === null,
  keyGenerator: (req: Request) => `session-check-user:${signedSessionUser(req)}`,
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
 * POST /auth/password/validate, /auth/password/update, /auth/account/delete/code and /auth/account/delete
 * (one shared bucket, after MandatoryTokenFilter):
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

/** POST /auth/account/delete/code, per user: only codes that were sent count. */
export const deletionCodeRequestLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 3,
  skipFailedRequests: true,
  keyGenerator: (req: Request) => `deletion-code-user:${req.user?.id ?? "none"}`,
  message: "Too many codes requested. Please try again in 15 minutes.",
});

/** POST /auth/account/delete, per user: only failures count. */
export const deletionCodeVerifyLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req: Request) => `deletion-verify-user:${req.user?.id ?? "none"}`,
  message: "Too many incorrect codes. Please try again in 15 minutes.",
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

/**
 * GET /auth/admin/request-logs*, per user (after MandatoryTokenFilter): searching as you type would use
 * up `adminLimiter` in minutes.
 */
export const requestLogLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 60,
  keyGenerator: (req: Request) => `request-log-user:${req.user?.id ?? "none"}`,
  message: "Too many log searches. Please slow down.",
});

/** `/domains`, per user (after MandatoryTokenFilter): each request calls Vercel and Cloudflare. */
export const domainLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 30,
  keyGenerator: (req: Request) => `domain-user:${req.user?.id ?? "none"}`,
  message: "Too many domain requests. Please slow down.",
});

const stepUpRequestKey = (userId: number | undefined) => `step-up-request-user:${userId ?? "none"}`;

/** POST /auth/admin/step-up/request, per user: only codes that were sent and never used count. */
export const stepUpRequestLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 3,
  skipFailedRequests: true,
  keyGenerator: (req: Request) => stepUpRequestKey(req.user?.id),
  message: "Too many codes requested. Please try again in 15 minutes.",
});

/** A code was used, so the owner isn't guessing or flooding the inbox: start the count again. */
export function resetStepUpRequestCount(userId: number): void {
  stepUpRequestLimiter.resetKey(stepUpRequestKey(userId));
}

/** POST /auth/admin/step-up/verify, per user: only failures count. */
export const stepUpVerifyLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req: Request) => `step-up-verify-user:${req.user?.id ?? "none"}`,
  message: "Too many incorrect codes. Please try again in 15 minutes.",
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

/** Public `/guestbook/*` per IP: generous, because a venue's Wi-Fi puts every guest on one address. */
export const guestbookIpLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 3000,
  message: "Too many requests. Please slow down.",
});

/** …and per guest session token (requests without one are only counted by the IP limiter). */
export const guestbookTokenLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 60,
  skip: (req) => !req.headers[GUEST_TOKEN_HEADER],
  keyGenerator: (req: Request) => `guestbook-guest:${sha256Hex(String(req.headers[GUEST_TOKEN_HEADER]))}`,
  message: "Too many requests. Please slow down.",
});

/**
 * `/guestbook/admin/*`, outside the global bucket so that nothing else on the venue's Wi-Fi can stop the
 * owner pausing or hiding. Per IP only failed requests without a signed session count (before auth),
 * so anonymous noise never blocks a signed-in owner…
 */
export const guestbookAdminFailureLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 100,
  skipSuccessfulRequests: true,
  skip: (req) => signedSessionUser(req) !== null,
  message: "Too many requests. Please slow down.",
});

/** …and each signed-in user has their own allowance (runs after MandatoryTokenFilter). */
export const guestbookAdminUserLimiter = limiter({
  windowMs: Time.MINUTE_MS,
  limit: 300,
  keyGenerator: (req: Request) => `guestbook-admin-user:${req.user?.id ?? "none"}`,
  message: "Too many requests. Please slow down.",
});

/** Creating guestbooks, per user: any account may, so a script can't churn through rows. */
export const guestbookCreateLimiter = limiter({
  windowMs: Time.HOUR_MS,
  limit: 10,
  // a form sent back to be corrected makes no row
  skipFailedRequests: true,
  keyGenerator: (req: Request) => `guestbook-create-user:${req.user?.id ?? "none"}`,
  message: "Too many new guestbooks. Please try again later.",
});

const notesCodeKey = (userId: number | undefined) => `guestbook-notes-code-user:${userId ?? "none"}`;

/** Codes for a guestbook's secret notes, per account: only codes that were sent and never used count. */
export const notesCodeRequestLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 3,
  skipFailedRequests: true,
  keyGenerator: (req: Request) => notesCodeKey(req.user?.id),
  message: "Too many codes requested. Please try again in 15 minutes.",
});

/** A code was used, so nobody is guessing or flooding the inbox: start the count again. */
export function resetNotesCodeRequestCount(userId: number): void {
  notesCodeRequestLimiter.resetKey(notesCodeKey(userId));
}

/** …and checking them: only failures count. */
export const notesCodeVerifyLimiter = limiter({
  windowMs: 15 * Time.MINUTE_MS,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req: Request) => `guestbook-notes-verify-user:${req.user?.id ?? "none"}`,
  message: "Too many incorrect codes. Please try again in 15 minutes.",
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
