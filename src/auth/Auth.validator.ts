import { Exceptions } from "../exceptions/AppExceptions.js";
import { StructuralValidationUtilities as V, charLength } from "../utils/StructuralValidationUtilities.js";
import { TELEGRAM_LOG_MODULE_KEYS } from "../utils/logging/TelegramLogModules.js";
import { Systems } from "../constants/Systems.js";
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

const OTP_REGEX = /^\d{6}$/;

// Systems new accounts may be created under. Login/verify don't check this so
// rows created before the allowlist existed keep working.
const REGISTER_SYSTEMS: string[] = [Systems.FNDOM, Systems.COUPLE];

// tb_aa_auth_user column widths (initial schema): username VARCHAR(64), email VARCHAR(255), `system` VARCHAR(256).
export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 64;
export const EMAIL_MAX_LENGTH = 255;
export const SYSTEM_MAX_LENGTH = 256;

// Mirrored client-side by fndom `utilities/PasswordUtils.ts` (isPasswordValid).
const PASSWORD_MIN_LENGTH = 8;
/** bcrypt only hashes the first 72 bytes, so a longer password would match on any shared 72-byte prefix. */
export const PASSWORD_MAX_BYTES = 72;

/** Shared by register and profile username change. Returns the trimmed username. */
export function validateUsername(value: unknown, fieldName: string): string {
  const username = V.requiredText(value, fieldName, USERNAME_MAX_LENGTH);
  const isLongEnough = charLength(username) >= USERNAME_MIN_LENGTH;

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
  const password = validateNewPassword(body.password, "password");
  const system = validateSystem(body.system);
  const isAllowedSystem = REGISTER_SYSTEMS.includes(system);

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

  if (!isValid) throw new Exceptions.InvalidRequest("roles", "format");
  return { roles: roles as string[] };
}

export function validateTelegramLogToggleBody(body: Record<string, unknown>): AuthTelegramLogToggleBody {
  V.requiredBoolean(body.enabled, "enabled");
  return { enabled: body.enabled as boolean };
}
