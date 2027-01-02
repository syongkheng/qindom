import type { GuestbookDeletionImpactDto } from "../guestbook/Guestbook.types.js";
// Request bodies and response DTOs for /auth. Request-log DTOs live in utils/logging/RequestLog.types.ts
// (owned by RequestLogStore).

/** `tb_aa_auth_user.state` values. */
export const UserState = {
  /** Registered, email not verified yet. */
  REGISTER: "REGISTER",
  ACTIVE: "ACTIVE",
} as const;
export type UserState = (typeof UserState)[keyof typeof UserState];

// ── Request bodies ─────────────────────────────────────────────

/** `/preflight` and `/resend-verify`. `email` is lowercased + trimmed. */
export interface AuthEmailBody {
  email: string;
  system: string;
}

export interface AuthLoginBody extends AuthEmailBody {
  password: string;
}

export interface AuthRegisterBody extends AuthLoginBody {
  username: string;
  /** Privacy policy version the person agreed to. */
  consentVersion: string;
}

export interface AuthConsentBody {
  consentVersion: string;
}

export interface AuthVerifyEmailBody extends AuthLoginBody {
  /** 6 digits. */
  code: string;
}

export interface AuthPasswordValidateBody {
  password: string;
}

export interface AuthPasswordUpdateBody {
  currentPassword: string;
  newPassword: string;
}

export interface AuthAccountDeleteCodeBody {
  password: string;
}

export interface AuthAccountDeleteBody extends AuthAccountDeleteCodeBody {
  /** The 6 digits emailed by `/account/delete/code`. */
  code: string;
}

export interface AuthUserRolesBody {
  roles: string[];
}

export interface AuthStepUpVerifyBody {
  code: string;
}

// ── Responses ──────────────────────────────────────────────────

export interface AuthPreflightDto {
  exist: boolean;
  nextStep: "register" | "login";
}

export interface AuthRegisteredDto {
  requiresVerification: true;
  email: string;
}

/** Login / verify-email response. The JWT itself only ever travels in the `jwt_token` cookie. */
export interface AuthSessionDto {
  username: string;
  roles: string[];
  /** Whether the account has agreed to the privacy policy; false → fndom asks once. */
  consented: boolean;
}

/** Service result for a new session: the controller sets `token` as a cookie and returns only `session`. */
export interface AuthIssuedSession {
  token: string;
  session: AuthSessionDto;
}

export interface AuthVerificationDto extends AuthSessionDto {
  exist: true;
}

export interface AuthVerifyCodeSentDto {
  sent: true;
}

export interface AuthConsentDto {
  consented: true;
}

export interface AuthLoggedOutDto {
  loggedOut: true;
}

export interface AuthPasswordValidityDto {
  isValid: boolean;
}

export interface AuthUpdatedDto {
  updated: true;
}

export interface AuthAccountDeleteCodeDto {
  sent: true;
  resendInSeconds: number;
}

/** What deleting the account would do to other things the user should know about first. */
export interface AuthAccountDeletionCheckDto {
  guestbooks: GuestbookDeletionImpactDto[];
}

export interface AuthAccountDeletedDto {
  deleted: true;
}

/** What each module needs to anonymise its rows when an account is deleted. */
export interface AccountAnonymisation {
  userId: number;
  /** Replaces every personal text field (`deletedPlaceholder`). */
  placeholder: string;
  /** One time for the whole deletion (ms). */
  now: number;
}

/** One row of the admin user list. Never includes the password hash, token or OTP fields. */
export interface AuthAdminUserDto {
  /** The external id. */
  id: string;
  username: string;
  email: string | null;
  system: string;
  roles: string[];
  state: string;
  lastLoggedInDt: number | null;
  createdDt: number;
}

export interface AuthStepUpCodeSentDto {
  sent: true;
  resendInSeconds: number;
}

export interface AuthStepUpTokenDto {
  /** Sent back as `X-Admin-Step-Up`. */
  token: string;
  /** Epoch ms. */
  expiresAt: number;
}
