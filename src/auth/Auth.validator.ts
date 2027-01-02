import { Exceptions } from "../exceptions/AppExceptions.js";
import { StructuralValidationUtilities as V, charLength } from "../utils/StructuralValidationUtilities.js";
import { requireConsent } from "../utils/ConsentUtilities.js";
import { EXTERNAL_ID_PATTERN } from "../utils/ExternalIdUtilities.js";
import { isValidRole } from "./Permission.js";
import { isReservedForDeleted } from "./AccountDeletion.placeholder.js";
import {
  AuthAccountDeleteBody,
  AuthAccountDeleteCodeBody,
  AuthConsentBody,
  AuthEmailBody,
  AuthLoginBody,
  AuthPasswordUpdateBody,
  AuthPasswordValidateBody,
  AuthRegisterBody,
  AuthStepUpVerifyBody,
  AuthUserRolesBody,
  AuthVerifyEmailBody,
} from "./Auth.types.js";
import { RequestLogQuery, RequestLogStatus } from "../utils/logging/RequestLog.types.js";

const OTP_REGEX = /^\d{6}$/;

// Systems new accounts may be created under. Login/verify don't check this so
// rows created before the allowlist existed keep working.
const REGISTER_SYSTEMS = ["fnd"];

// tb_aa_auth_user column widths (initial schema): username VARCHAR(64), email VARCHAR(255), `system` VARCHAR(256).
export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 64;
export const EMAIL_MAX_LENGTH = 255;
export const SYSTEM_MAX_LENGTH = 256;

// Mirrored client-side by fndom `utilities/PasswordUtils.ts` (isPasswordValid).
const PASSWORD_MIN_LENGTH = 8;
/** bcrypt only hashes the first 72 bytes, so a longer password would match on any shared 72-byte prefix. */
export const PASSWORD_MAX_BYTES = 72;

/**
 * Shared by register and profile username change. Returns the trimmed username. Deleted accounts'
 * placeholders are reserved.
 */
export function validateUsername(value: unknown, fieldName: string): string {
  const username = V.requiredText(value, fieldName, USERNAME_MAX_LENGTH);
  const isLongEnough = charLength(username) >= USERNAME_MIN_LENGTH;

  if (!isLongEnough || isReservedForDeleted(username)) throw new Exceptions.InvalidRequest(fieldName, "format");
  return username;
}

/** ≥ 8 chars with a lowercase letter, an uppercase letter, a digit and a symbol. */
export function isStrongPassword(password: string): boolean {
  return (
    password.length >= PASSWORD_MIN_LENGTH &&
    /[a-z]/.test(password) &&
    /[A-Z]/.test(password) &&
    /\d/.test(password) &&
    /[^A-Za-z0-9]/.test(password)
  );
}

const fitsBcrypt = (password: string) => Buffer.byteLength(password, "utf8") <= PASSWORD_MAX_BYTES;

/** An existing password (login, verify, re-check), kept as sent. Over 72 bytes → 400 `invalid_request_<field>`. */
function validatePassword(value: unknown, fieldName: string): string {
  V.requiredString(value, fieldName);
  const password = value as string;
  if (!fitsBcrypt(password)) throw new Exceptions.InvalidRequest(fieldName, "format");
  return password;
}

/** A password being set (register, update), kept as sent. Over 72 bytes or not strong → 400 `weak_password`. */
function validateNewPassword(value: unknown, fieldName: string): string {
  V.requiredString(value, fieldName);
  const password = value as string;
  const isStrong = fitsBcrypt(password) && isStrongPassword(password);

  if (!isStrong) throw new Exceptions.WeakPassword();
  return password;
}

/** Checked as sent (a padded address fails the format check), capped at the column, then lowercased + trimmed. */
function validateEmail(value: unknown): string {
  V.requiredEmail(value, "email");
  return V.requiredText(value, "email", EMAIL_MAX_LENGTH).toLowerCase();
}

function validateSystem(value: unknown): string {
  return V.requiredText(value, "system", SYSTEM_MAX_LENGTH);
}

// ── Public auth bodies ─────────────────────────────────────────

/** `/preflight` and `/resend-verify`. */
export function validateEmailBody(body: Record<string, unknown>): AuthEmailBody {
  const email = validateEmail(body.email);
  return { email, system: validateSystem(body.system) };
}

export function validateLoginBody(body: Record<string, unknown>): AuthLoginBody {
  const email = validateEmail(body.email);
  const password = validatePassword(body.password, "password");
  return { email, password, system: validateSystem(body.system) };
}

export function validateRegisterBody(body: Record<string, unknown>): AuthRegisterBody {
  const username = validateUsername(body.username, "username");
  const email = validateEmail(body.email);
  if (isReservedForDeleted(email)) throw new Exceptions.InvalidRequest("email", "format");
  const password = validateNewPassword(body.password, "password");
  const system = validateSystem(body.system);
  const isAllowedSystem = REGISTER_SYSTEMS.includes(system);

  if (!isAllowedSystem) throw new Exceptions.InvalidRequest("system", "format");
  return { username, email, password, system, consentVersion: requireConsent(body.consentVersion) };
}

export function validateConsentBody(body: Record<string, unknown>): AuthConsentBody {
  return { consentVersion: requireConsent(body.consentVersion) };
}

export function validateVerifyEmailBody(body: Record<string, unknown>): AuthVerifyEmailBody {
  const email = validateEmail(body.email);
  const system = validateSystem(body.system);
  V.required(body.code, "code");
  V.regex(body.code, OTP_REGEX, "code");
  const password = validatePassword(body.password, "password");
  return { email, system, code: body.code as string, password };
}

export function validatePasswordValidateBody(body: Record<string, unknown>): AuthPasswordValidateBody {
  return { password: validatePassword(body.password, "password") };
}

export function validateAccountDeleteCodeBody(body: Record<string, unknown>): AuthAccountDeleteCodeBody {
  return { password: validatePassword(body.password, "password") };
}

export function validateAccountDeleteBody(body: Record<string, unknown>): AuthAccountDeleteBody {
  V.regex(body.code, /^\d{6}$/, "code");
  return { ...validateAccountDeleteCodeBody(body), code: body.code as string };
}

export function validatePasswordUpdateBody(body: Record<string, unknown>): AuthPasswordUpdateBody {
  const currentPassword = validatePassword(body.currentPassword, "currentPassword");
  const newPassword = validateNewPassword(body.newPassword, "newPassword");
  return { currentPassword, newPassword };
}

// ── Admin params and bodies ────────────────────────────────────

/** A user is named by external id: the auto-increment id is never taken from a client. */
export function validateUserIdParam(raw: string): string {
  if (!EXTERNAL_ID_PATTERN.test(raw)) throw new Exceptions.InvalidRequest("id", "format");
  return raw;
}

export function validateUserRolesBody(body: Record<string, unknown>): AuthUserRolesBody {
  const { roles } = body;
  const isValid = Array.isArray(roles) && roles.every(isValidRole);

  if (!isValid) throw new Exceptions.InvalidRequest("roles", "format");
  return { roles: roles as string[] };
}

export function validateStepUpVerifyBody(body: Record<string, unknown>): AuthStepUpVerifyBody {
  V.required(body.code, "code");
  V.regex(body.code, OTP_REGEX, "code");
  return { code: body.code as string };
}

// ── Request-log search (query string) ──────────────────────────

const LOG_SEARCH_MAX_LENGTH = 200;
const LOG_DEFAULT_LIMIT = 50;
const LOG_MAX_LIMIT = 200;
const LOG_DATE = /^\d{4}-\d{2}-\d{2}$/;
const LOG_CURSOR = /^(\d{4}-\d{2}-\d{2}):(\d{1,9})$/;
const LOG_METHODS = ["GET", "POST", "HEAD", "OPTIONS", "PUT", "PATCH", "DELETE"];

/** A query parameter: absent or blank = not filtering; repeated (`?q=a&q=b`) or too long → 400. */
function queryText(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Exceptions.InvalidRequest(field, "format");
  if (value.length > LOG_SEARCH_MAX_LENGTH) throw new Exceptions.InvalidRequest(field, "limit");
  return value.trim() || undefined;
}

export function validateRequestLogQuery(query: Record<string, unknown>): RequestLogQuery {
  const q = queryText(query.q, "q");
  const path = queryText(query.path, "path");
  const method = queryText(query.method, "method")?.toUpperCase();
  if (method && !LOG_METHODS.includes(method)) throw new Exceptions.InvalidRequest("method", "format");

  const status = queryText(query.status, "status") ?? RequestLogStatus.ERRORS;
  const statuses: string[] = Object.values(RequestLogStatus);
  if (!statuses.includes(status)) throw new Exceptions.InvalidRequest("status", "format");

  const date = queryText(query.date, "date");
  if (date && !LOG_DATE.test(date)) throw new Exceptions.InvalidRequest("date", "format");

  const source = queryText(query.source, "source");

  const rawCursor = queryText(query.cursor, "cursor");
  const cursor = rawCursor ? LOG_CURSOR.exec(rawCursor) : null;
  if (rawCursor && !cursor) throw new Exceptions.InvalidRequest("cursor", "format");

  const limit = Number(queryText(query.limit, "limit") ?? LOG_DEFAULT_LIMIT);
  if (!Number.isInteger(limit) || limit < 1 || limit > LOG_MAX_LIMIT) {
    throw new Exceptions.InvalidRequest("limit", "format");
  }

  return {
    q,
    path,
    method,
    source,
    status: status as RequestLogStatus,
    date,
    cursor: cursor ? { date: cursor[1], line: Number(cursor[2]) } : undefined,
    limit,
  };
}
