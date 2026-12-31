import jwt from "jsonwebtoken";
import { Time } from "../constants/Time.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { ISessionTokenPayload } from "./Token.types.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { logger } from "../utils/logging/Logger.js";

/** The only algorithm we sign with and accept (pinned so `alg: none` / RS↔HS confusion can't happen). */
export const JWT_ALGORITHM = "HS256";
/** Session length. The auth cookie's `maxAge` uses the same value. */
export const JWT_TTL_MS = 30 * Time.DAY_MS;

const JWT_SECRET_ENV = "JWT_SECRET";

/**
 * Read lazily (on call, not at import; see config/README.md), so tests can set it per case.
 * index.ts calls this once at boot to fail fast.
 */
export function getJwtSecret(): string {
  const secret = process.env[JWT_SECRET_ENV];
  if (!secret) throw new Error(`${JWT_SECRET_ENV} environment variable not set`);
  return secret;
}

/** Signs a session JWT. Throws `UnknownException` if signing fails. */
export function signToken(payload: ISessionTokenPayload): string {
  try {
    const { id, username, system, roles, lastLoggedInDt } = payload;
    return jwt.sign({ id, username, system, roles, lastLoggedInDt }, getJwtSecret(), {
      algorithm: JWT_ALGORITHM,
      expiresIn: JWT_TTL_MS / Time.SECOND_MS,
    });
  } catch (error) {
    logger.error("TokenService.signToken", `Failed to sign token: ${toMessage(error)}`);
    throw Object.assign(new Exceptions.Unknown(), { cause: error });
  }
}

/**
 * Verifies signature, algorithm, expiry and that `id` is an external id (a session from before
 * external ids carries a number, and has to sign in again). Throws jsonwebtoken's errors
 * (callers distinguish `jwt.TokenExpiredError`). Does NOT check DB revocation.
 */
export function verifyToken(token: string): ISessionTokenPayload {
  const payload = jwt.verify(token, getJwtSecret(), { algorithms: [JWT_ALGORITHM] }) as ISessionTokenPayload;
  if (typeof payload.id !== "string") throw new jwt.JsonWebTokenError("The token id is not an external id");
  return payload;
}
