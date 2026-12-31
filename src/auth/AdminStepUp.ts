import crypto from "crypto";
import { Request } from "express";
import jwt from "jsonwebtoken";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { getJwtSecret, JWT_ALGORITHM } from "../token/Token.service.js";
import { Time } from "../constants/Time.js";
import { JWT_COOKIE } from "../utils/AuthCookieUtilities.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { getUser, requireRole } from "../utils/RequestUtilities.js";
import { Roles } from "./Permission.js";

// The second step for the OWNER's admin routes: a token handed out for an emailed code
// (`AdminStepUp.service.ts`), sent back in a header and tied to the session it was earned in.

export const STEP_UP_HEADER = "x-admin-step-up";
export const STEP_UP_TTL_MS = 12 * Time.HOUR_MS;

/** Its own key, so a step-up token can never pass as a session token, or the other way round. */
const KEY_LABEL = "admin-step-up";
const signingKey = () => crypto.createHmac("sha256", getJwtSecret()).update(KEY_LABEL).digest();

/** `userId` is the external id. */
export function signStepUpToken(userId: string, sessionToken: string): string {
  return jwt.sign({ id: userId, sid: sha256Hex(sessionToken) }, signingKey(), {
    algorithm: JWT_ALGORITHM,
    expiresIn: STEP_UP_TTL_MS / Time.SECOND_MS,
  });
}

function isStepUpTokenValid(token: unknown, userId: string, sessionToken: unknown): boolean {
  if (typeof token !== "string" || typeof sessionToken !== "string") return false;
  try {
    const claims = jwt.verify(token, signingKey(), { algorithms: [JWT_ALGORITHM] }) as jwt.JwtPayload;
    return claims.id === userId && claims.sid === sha256Hex(sessionToken);
  } catch {
    return false;
  }
}

/**
 * Every OWNER-only route calls this: the role (403 `forbidden_access`), then an unexpired step-up token
 * for this user and session (403 `admin_step_up_required`, never 401: the session itself is fine).
 */
export function requireOwner(req: Request): void {
  requireRole(req, Roles.OWNER);
  const isSteppedUp = isStepUpTokenValid(
    req.headers[STEP_UP_HEADER],
    getUser(req).externalId,
    req.cookies?.[JWT_COOKIE],
  );
  if (!isSteppedUp) throw new Exceptions.AdminStepUpRequired();
}
