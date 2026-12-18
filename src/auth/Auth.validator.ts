import { Exceptions } from "../exceptions/AppExceptions.js";
import { LogEmoji } from "../constants/LogEmoji.js";
import { StructuralValidationUtilities as V, charLength } from "../utils/StructuralValidationUtilities.js";
import { TELEGRAM_LOG_MODULE_KEYS } from "../utils/logging/TelegramLogModules.js";
import { isValidRole } from "./Permission.js";
import {
  AuthEmailBody,
  AuthLoginBody,
  AuthPasswordUpdateBody,
  AuthPasswordValidateBody,
  AuthRegisterBody,
  AuthTelegramLogToggleBody,
  AuthUserRolesBody,
  AuthVerifyEmailBody,
} from "./Auth.types.js";
import { trace } from "../utils/logging/Trace.js";
import { RequestLogListQuery, RequestLogStatusFilter } from "../utils/logging/RequestLog.types.js";
import { MAX_LIST_LIMIT } from "../utils/logging/RequestLogSearch.js";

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

// Request ids are "req_" + 12 hex (RestRequestLogger); 5 hex = ids already in older log files.
const REQUEST_ID_REGEX = /^req_([0-9a-f]{12}|[0-9a-f]{5})$/i;

const RECENT_LOGS_DEFAULT_LIMIT = 3;
const RECENT_LOGS_MIN_LIMIT = 1;
const RECENT_LOGS_MAX_LIMIT = 20;

/** Shared by register and profile username change. Returns the trimmed username. */
export function validateUsername(value: unknown, fieldName: string): string {
  const username = V.requiredText(value, fieldName, USERNAME_MAX_LENGTH);
  const isLongEnough = charLength(username) >= USERNAME_MIN_LENGTH;
  trace.line(`'${fieldName}' ≥${USERNAME_MIN_LENGTH} chars ${isLongEnough ? LogEmoji.success : LogEmoji.error} `);
  if (!isLongEnough) throw new Exceptions.InvalidRequest(fieldName, "format");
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

function fitsBcrypt(password: string, fieldName: string): boolean {
  const fits = Buffer.byteLength(password, "utf8") <= PASSWORD_MAX_BYTES;
  trace.line(`'${fieldName}' ≤${PASSWORD_MAX_BYTES} bytes ${fits ? LogEmoji.success : LogEmoji.error} `);
  return fits;
}

/** An existing password (login, verify, re-check), kept as sent. Over 72 bytes → 400 `invalid_request_<field>`. */
function validatePassword(value: unknown, fieldName: string): string {
  V.requiredString(value, fieldName);
  const password = value as string;
  if (!fitsBcrypt(password, fieldName)) throw new Exceptions.InvalidRequest(fieldName, "format");
  return password;
}

/** A password being set (register, update), kept as sent. Over 72 bytes or not strong → 400 `weak_password`. */
function validateNewPassword(value: unknown, fieldName: string): string {
  V.requiredString(value, fieldName);
  const password = value as string;
  const isStrong = fitsBcrypt(password, fieldName) && isStrongPassword(password);
  trace.line(`'${fieldName}' strength ${isStrong ? LogEmoji.success : LogEmoji.error} `);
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
  const password = validateNewPassword(body.password, "password");
  const system = validateSystem(body.system);
  const isAllowedSystem = REGISTER_SYSTEMS.includes(system);
  trace.line(`'system' allowlist ${isAllowedSystem ? LogEmoji.success : LogEmoji.error} `);
  if (!isAllowedSystem) throw new Exceptions.InvalidRequest("system", "format");
  return { username, email, password, system };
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

export function validatePasswordUpdateBody(body: Record<string, unknown>): AuthPasswordUpdateBody {
  const currentPassword = validatePassword(body.currentPassword, "currentPassword");
  const newPassword = validateNewPassword(body.newPassword, "newPassword");
  return { currentPassword, newPassword };
}

// ── Admin params and bodies ────────────────────────────────────

function positiveIntParam(raw: string, fieldName: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Exceptions.InvalidRequest(fieldName, "format");
  return value;
}

export function validateUserIdParam(raw: string): number {
  return positiveIntParam(raw, "id");
}

export function validateTelegramChatIdParam(raw: string): number {
  return positiveIntParam(raw, "chatId");
}

export function validateTelegramModuleKeyParam(raw: string): string {
  if (!TELEGRAM_LOG_MODULE_KEYS.some((m) => m.key === raw)) throw new Exceptions.InvalidRequest("moduleKey", "format");
  return raw;
}

export function validateUserRolesBody(body: Record<string, unknown>): AuthUserRolesBody {
  const { roles } = body;
  const isValid = Array.isArray(roles) && roles.every(isValidRole);
  trace.line(`'roles' role format ${isValid ? LogEmoji.success : LogEmoji.error} `);
  if (!isValid) throw new Exceptions.InvalidRequest("roles", "format");
  return { roles: roles as string[] };
}

export function validateTelegramLogToggleBody(body: Record<string, unknown>): AuthTelegramLogToggleBody {
  V.requiredBoolean(body.enabled, "enabled");
  return { enabled: body.enabled as boolean };
}

export function validateRequestIdParam(raw: string): string {
  if (!REQUEST_ID_REGEX.test(raw)) throw new Exceptions.InvalidRequest("requestId", "format");
  return raw;
}

const REQUEST_LOG_STATUS_FILTERS: readonly RequestLogStatusFilter[] = ["all", "4xx", "5xx", "errors"];
const REQUEST_LOG_METHODS = ["GET", "POST", "OPTIONS", "HEAD", "PUT", "PATCH", "DELETE"];
const LOG_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const LOG_CURSOR_REGEX = /^\d{4}-\d{2}-\d{2}:\d+$/;
const LOG_PATH_FILTER_MAX_LENGTH = 200;
const LOG_LIST_MIN_LIMIT = 1;

/**
 * `GET /admin/request-logs?status=&date=&method=&path=&limit=&before=`. Every field optional; a
 * present but malformed one → 400 `invalid_request_<field>`; `limit` is clamped to 1..MAX_LIST_LIMIT.
 */
export function validateRequestLogListQuery(query: Record<string, unknown>): RequestLogListQuery {
  const text = (field: string): string | undefined => {
    const value = query[field];
    if (value === undefined || value === "") return undefined;
    if (typeof value !== "string") throw new Exceptions.InvalidRequest(field, "format");
    return value;
  };
  const status = text("status") ?? "all";
  if (!(REQUEST_LOG_STATUS_FILTERS as readonly string[]).includes(status)) {
    throw new Exceptions.InvalidRequest("status", "format");
  }
  const date = text("date");
  if (date !== undefined && !LOG_DATE_REGEX.test(date)) throw new Exceptions.InvalidRequest("date", "format");
  const method = text("method")?.toUpperCase();
  if (method !== undefined && !REQUEST_LOG_METHODS.includes(method)) {
    throw new Exceptions.InvalidRequest("method", "format");
  }
  const path = text("path");
  if (path !== undefined && charLength(path) > LOG_PATH_FILTER_MAX_LENGTH) {
    throw new Exceptions.InvalidRequest("path", "limit");
  }
  const before = text("before");
  if (before !== undefined && !LOG_CURSOR_REGEX.test(before)) throw new Exceptions.InvalidRequest("before", "format");
  const rawLimit = text("limit");
  const limit =
    rawLimit === undefined
      ? undefined
      : Math.min(Math.max(Number(rawLimit) || MAX_LIST_LIMIT, LOG_LIST_MIN_LIMIT), MAX_LIST_LIMIT);

  return { status: status as RequestLogStatusFilter, date, method, pathContains: path, limit, before };
}

/** Lenient: anything unparseable falls back to the default; numbers are clamped to 1..20. */
export function parseRecentLogsLimit(raw: unknown): number {
  return Math.min(Math.max(Number(raw) || RECENT_LOGS_DEFAULT_LIMIT, RECENT_LOGS_MIN_LIMIT), RECENT_LOGS_MAX_LIMIT);
}
