import crypto from "crypto";
import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { trace } from "../utils/logging/Trace.js";
import { ControllerResponse } from "../models/responses/ControllerResponse.js";
import { IDecodedTokenUser } from "../token/Token.types.js";
import { ITB_AA_AUTH_USER } from "../models/databases/tb_aa_auth_user.js";
import db from "../config/db/mysql.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { JWT_COOKIE, CSRF_COOKIE } from "../utils/AuthCookieUtilities.js";
import { verifyToken } from "../token/Token.service.js";
import { parseRoles } from "../auth/Permission.js";
import { handleException } from "../utils/RequestUtilities.js";

const USER_TABLE = "tb_aa_auth_user";
const SESSION_COLUMNS = ["id", "token", "roles"] as const;
const CSRF_HEADER = "x-csrf-token";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// fndom contract: HttpClient treats `401` + envelope status `token_invalid` as "logged out", so these
// two keep their custom status text and plain-string data instead of the registry error shape.
const UNAUTHORIZED = 401;
const FORBIDDEN = 403;
const TOKEN_INVALID = "token_invalid";
const CSRF_INVALID = "csrf_invalid";
const AUTH_REQUIRED_MESSAGE = "Authentication required.";
const SESSION_REVOKED_MESSAGE = "Your session is no longer valid. Please log in again.";
const SESSION_EXPIRED_MESSAGE = "Your session has expired. Please log in again.";
const INVALID_TOKEN_MESSAGE = "Invalid authentication. Please log in again.";
const CSRF_INVALID_MESSAGE = "Invalid or missing CSRF token.";
const SESSION_CHECK_FAILED_MESSAGE = "Failed to check your session. Please try again later.";
const MANDATORY_LABEL = "MandatoryTokenFilter";
const OPTIONAL_LABEL = "OptionalTokenFilter";

/**
 * Double-submit check: on non-safe methods the `X-CSRF-Token` header must equal the `csrf_token` cookie
 * (timing-safe). Lengths are compared in UTF-8 bytes (user decision M3), so a header with the cookie's
 * character count but more bytes is a plain mismatch (403) instead of a `timingSafeEqual` throw.
 */
function isCsrfValid(req: Request): boolean {
  if (SAFE_METHODS.has(req.method)) return true;

  const header = req.headers[CSRF_HEADER];
  const cookie = req.cookies?.[CSRF_COOKIE];
  if (typeof header !== "string" || typeof cookie !== "string") return false;

  const headerBytes = Buffer.from(header);
  const cookieBytes = Buffer.from(cookie);
  if (headerBytes.byteLength !== cookieBytes.byteLength) return false;
  return crypto.timingSafeEqual(headerBytes, cookieBytes);
}

/**
 * Checks the verified token is still the user's current token in the DB (single-session revocation:
 * logout / password change rotate it). Id and roles come from the DB row, not the JWT. Returns null
 * when the user is gone or the token was rotated; a failed lookup throws the DB's error.
 */
async function loadSessionUser(decoded: IDecodedTokenUser, token: string): Promise<IDecodedTokenUser | null> {
  const user = await db.findOne<ITB_AA_AUTH_USER>(
    USER_TABLE,
    { username_system: `${decoded.username}_${decoded.system}`, record_status: RecordStatus.ACTIVE },
    SESSION_COLUMNS,
  );
  if (!user || user.token !== token) return null;
  return { ...decoded, id: user.id!, roles: parseRoles(user.roles) };
}

/**
 * Same JWT + DB revocation check as MandatoryTokenFilter, for callers outside the
 * Express chain (the camera dashboard WebSocket upgrade). Returns null when the
 * token is missing, invalid, expired or no longer the user's current token.
 * A failed lookup (DB down) throws, like the filters' 500 (user decision M2): the
 * upgrade handler answers it with 500 instead of a misleading 401.
 * CSRF is the caller's job (WebSockets check Origin instead).
 */
export async function resolveSessionUser(token: string | undefined): Promise<IDecodedTokenUser | null> {
  if (!token) return null;
  let decoded: IDecodedTokenUser;
  try {
    decoded = verifyToken(token);
  } catch {
    return null;
  }
  return loadSessionUser(decoded, token);
}

/** What a session check decided; the filters answer outside the log step (see `checkSession`). */
type SessionCheck =
  | { kind: "ok"; user: IDecodedTokenUser }
  | { kind: "missing" }
  | { kind: "expired" }
  | { kind: "invalid" }
  | { kind: "revoked" }
  | { kind: "csrf" }
  | { kind: "failed"; error: unknown };

/**
 * The shared JWT → DB revocation → CSRF check, recorded as one middleware step. The filters respond
 * (or call `next()`) after the step closes, so downstream events never land inside it.
 */
function checkSession(req: Request, label: string, optional: boolean): Promise<SessionCheck> {
  const visitor = optional ? " → visitor" : "";
  return trace.step(
    "VALIDATION",
    label,
    async (step): Promise<SessionCheck> => {
      const token = req.cookies?.[JWT_COOKIE];
      if (!token) {
        step.line("missing jwt cookie");
        return { kind: "missing" };
      }

      let decoded: IDecodedTokenUser;
      try {
        decoded = verifyToken(token);
      } catch (error) {
        const expired = !optional && error instanceof jwt.TokenExpiredError;
        step.line(expired ? "jwt expired" : `jwt invalid${visitor}`);
        return { kind: expired ? "expired" : "invalid" };
      }

      let user: IDecodedTokenUser | null;
      try {
        user = await loadSessionUser(decoded, token);
      } catch (error) {
        step.line("session lookup failed");
        return { kind: "failed", error };
      }
      if (!user) {
        step.line(`token revoked or user inactive${visitor}`);
        return { kind: "revoked" };
      }
      // A logged-in user's cookie is present: CSRF must be checked before trusting it.
      if (!isCsrfValid(req)) {
        step.line("csrf mismatch");
        return { kind: "csrf" };
      }
      return { kind: "ok", user };
    },
    { stage: "middleware" },
  );
}

/**
 * Requires a valid session cookie (401 `token_invalid` otherwise) and, on mutating requests, a
 * matching CSRF header (403 `csrf_invalid`), checked after the session. Sets `req.user`.
 * A failed session lookup (DB down) is a 500 (user decision M2), so fndom doesn't log the user out.
 */
export const MandatoryTokenFilter = (req: Request, res: Response, next: NextFunction) =>
  trace.within(req.trace, async () => {
    const cr = new ControllerResponse(req, res);
    const check = await checkSession(req, "JWT", false);
    switch (check.kind) {
      case "ok":
        req.user = check.user;
        return next();
      case "missing":
        return cr.result(UNAUTHORIZED, TOKEN_INVALID, AUTH_REQUIRED_MESSAGE);
      case "expired":
        return cr.result(UNAUTHORIZED, TOKEN_INVALID, SESSION_EXPIRED_MESSAGE);
      case "invalid":
        return cr.result(UNAUTHORIZED, TOKEN_INVALID, INVALID_TOKEN_MESSAGE);
      case "revoked":
        return cr.result(UNAUTHORIZED, TOKEN_INVALID, SESSION_REVOKED_MESSAGE);
      case "csrf":
        return cr.result(FORBIDDEN, CSRF_INVALID, CSRF_INVALID_MESSAGE);
      case "failed":
        return handleException(check.error, cr, MANDATORY_LABEL, SESSION_CHECK_FAILED_MESSAGE);
    }
  });

/**
 * Attaches `req.user` when the session cookie is valid (and then enforces CSRF on mutating
 * requests, 403). No cookie, or a bad/expired/revoked token → continues as a visitor; it never
 * answers 401. A failed session lookup (DB down) is a 500, like MandatoryTokenFilter (M2).
 */
export const OptionalTokenFilter = (req: Request, res: Response, next: NextFunction) =>
  trace.within(req.trace, async () => {
    if (!req.cookies?.[JWT_COOKIE]) return next();
    const check = await checkSession(req, "JWT (optional)", true);
    switch (check.kind) {
      case "ok":
        req.user = check.user;
        return next();
      case "csrf":
        return new ControllerResponse(req, res).result(FORBIDDEN, CSRF_INVALID, CSRF_INVALID_MESSAGE);
      case "failed":
        return handleException(
          check.error,
          new ControllerResponse(req, res),
          OPTIONAL_LABEL,
          SESSION_CHECK_FAILED_MESSAGE,
        );
      default:
        return next();
    }
  });
