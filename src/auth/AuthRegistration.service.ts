import crypto from "crypto";
import bcrypt from "bcrypt";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { ITB_AA_AUTH_USER } from "../models/databases/tb_aa_auth_user.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { Time } from "../constants/Time.js";
import { IS_DEV } from "../config/env.js";
import { MailerUtilities } from "../utils/MailerUtilities.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { maskEmail } from "../utils/logging/LogSanitizer.js";
import { AA_AUTH_USER_TABLE, AuthSessionService, BCRYPT_SALT_ROUNDS, SESSION_COLUMNS } from "./AuthSession.service.js";
import { verificationCodeMail } from "./Auth.emailTemplate.js";
import {
  AuthEmailBody,
  AuthIssuedSession,
  AuthPreflightDto,
  AuthRegisterBody,
  AuthRegisteredDto,
  AuthVerifyEmailBody,
  UserState,
} from "./Auth.types.js";
import { trace } from "../utils/logging/Trace.js";
import { logger } from "../utils/logging/Logger.js";

export const OTP_TTL_MINUTES = 15;
export const OTP_TTL_MS = OTP_TTL_MINUTES * Time.MINUTE_MS;
export const MAX_VERIFY_ATTEMPTS = 5;
/** Accepted instead of the stored OTP, only when `NODE_ENV === "dev"` (fndom skips the real send in dev). */
export const DEV_OTP_BYPASS_CODE = "111111";

const OTP_MODULUS = 1_000_000;
const OTP_DIGITS = 6;
const REGISTRATION_CREATED_BY = "SYSTEM";
const NO_ROLES = "[]";

const STALE_CHECK_COLUMNS = ["id", "email_verified", "verify_code_expires_at"];
const VERIFY_COLUMNS = [
  ...SESSION_COLUMNS,
  "password",
  "email_verified",
  "verify_code",
  "verify_code_expires_at",
  "verify_attempts",
];
const RESEND_COLUMNS = ["id", "username", "email_verified"];

/** Cryptographically random 6-digit code, uniform over 000000–999999 (`randomInt` has no modulo bias). */
export function generateOtp(): string {
  return crypto.randomInt(0, OTP_MODULUS).toString().padStart(OTP_DIGITS, "0");
}

/**
 * An unverified row whose OTP has lapsed was never proven to belong to the email's owner, so it is
 * treated as free: preflight routes to register and register releases it instead of blocking the
 * real owner forever.
 */
export function isStaleUnverified(
  user: Pick<ITB_AA_AUTH_USER, "email_verified" | "verify_code_expires_at">,
  now = Date.now(),
): boolean {
  return user.email_verified !== 1 && (!user.verify_code_expires_at || now > user.verify_code_expires_at);
}

export interface AuthRegistrationOptions {
  /** Accept `DEV_OTP_BYPASS_CODE`. Defaults to `IS_DEV`; injectable for tests. */
  devOtpBypass?: boolean;
  generateCode?: () => string;
}

/** Preflight, registration, email OTP verification and resend for `tb_aa_auth_user`. */
export class AuthRegistrationService {
  private readonly devOtpBypass: boolean;
  private readonly generateCode: () => string;

  constructor(
    private db: KnexSqlUtilities,
    private sessions = new AuthSessionService(db),
    { devOtpBypass = IS_DEV, generateCode = generateOtp }: AuthRegistrationOptions = {},
  ) {
    this.devOtpBypass = devOtpBypass;
    this.generateCode = generateCode;
  }

  async preflight({ email, system }: AuthEmailBody): Promise<AuthPreflightDto> {
    return trace.step("AUTH", "Checking account existence", async (step) => {
      const [existing] = await this.db.find<ITB_AA_AUTH_USER>(
        AA_AUTH_USER_TABLE,
        { email, system, record_status: RecordStatus.ACTIVE },
        { limit: 1, columns: STALE_CHECK_COLUMNS },
      );
      const found = !!existing && !isStaleUnverified(existing);
      step.done(found ? "email found" : "email not found");
      return found ? { exist: true, nextStep: "login" } : { exist: false, nextStep: "register" };
    });
  }

  async register({ username, email, password, system }: AuthRegisterBody): Promise<AuthRegisteredDto> {
    return trace.step("AUTH", "Registering new user", async (step) => {
      const usernameSystem = `${username}_${system}`;

      const byEmail = await this.db.find<ITB_AA_AUTH_USER>(
        AA_AUTH_USER_TABLE,
        { email, system, record_status: RecordStatus.ACTIVE },
        { limit: 1, columns: STALE_CHECK_COLUMNS },
      );
      if (byEmail.length > 0 && !isStaleUnverified(byEmail[0])) {
        step.done("email already registered");
        throw new Exceptions.EmailAlreadyRegistered();
      }
      const byUsername = await this.db.find<ITB_AA_AUTH_USER>(
        AA_AUTH_USER_TABLE,
        { username_system: usernameSystem, record_status: RecordStatus.ACTIVE },
        { limit: 1, columns: STALE_CHECK_COLUMNS },
      );
      if (byUsername.length > 0 && !isStaleUnverified(byUsername[0])) {
        step.done("username already taken");
        throw new Exceptions.UsernameAlreadyTaken();
      }

      // Soft-delete lapsed unverified rows holding this email or username. That
      // frees the username unique key and discards a squatter's chosen password.
      const staleIds = new Set([...byEmail, ...byUsername].map((u) => u.id!));
      for (const id of staleIds) {
        await this.db.update<ITB_AA_AUTH_USER>(
          AA_AUTH_USER_TABLE,
          { id, record_status: RecordStatus.ACTIVE },
          { record_status: RecordStatus.DELETED },
        );
      }

      const hashedPassword = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
      const code = this.generateCode();

      // `registration_failed` is an fndom contract (mapped to its own message), so insert/mail
      // failures keep this typed error rather than the generic 500.
      try {
        await this.db.insert<ITB_AA_AUTH_USER>(AA_AUTH_USER_TABLE, {
          username,
          email,
          email_verified: 0,
          verify_code: sha256Hex(code),
          verify_code_expires_at: Date.now() + OTP_TTL_MS,
          verify_attempts: 0,
          password: hashedPassword,
          system,
          roles: NO_ROLES,
          username_system: usernameSystem,
          state: UserState.REGISTER,
          created_dt: Date.now(),
          created_by: REGISTRATION_CREATED_BY,
          record_status: RecordStatus.ACTIVE,
        });
        await MailerUtilities.sendMail(verificationCodeMail(email, username, code, OTP_TTL_MINUTES));
      } catch (error) {
        step.done("insert or verification email failed");
        logger.error(
          "AuthRegistrationService.register",
          `Registration failed for ${maskEmail(email)}: ${toMessage(error)}`,
        );
        throw new Exceptions.Registration();
      }

      step.done("user created, verification email sent");
      return { requiresVerification: true, email };
    });
  }

  /**
   * Checks the OTP and the account password, then issues a session. Wrong passwords and wrong
   * codes share one attempt counter; at `MAX_VERIFY_ATTEMPTS` every try is refused (429).
   */
  async verifyEmail({ email, system, code, password }: AuthVerifyEmailBody): Promise<AuthIssuedSession> {
    return trace.step("AUTH", "Verifying email OTP", async (step) => {
      const byEmail = { email, system, record_status: RecordStatus.ACTIVE };
      const user = await this.db.findOne<ITB_AA_AUTH_USER>(AA_AUTH_USER_TABLE, byEmail, VERIFY_COLUMNS);
      if (!user) {
        step.done("user not found");
        throw new Exceptions.InvalidLoginCredentials();
      }

      // An already-verified account must NOT get a session from this endpoint:
      // the OTP is never checked past this point, so issuing a token here let
      // anyone log in as any verified user by POSTing an arbitrary code.
      // Verified users authenticate via /login with their password instead.
      if (user.email_verified === 1) {
        step.done("already verified, rejecting (use /login)");
        throw new Exceptions.EmailAlreadyRegistered();
      }

      const attempts = user.verify_attempts ?? 0;
      if (attempts >= MAX_VERIFY_ATTEMPTS) {
        step.done("max attempts exceeded");
        logger.warn("AuthRegistrationService.verifyEmail", `Max attempts exceeded for ${maskEmail(email)}`);
        throw new Exceptions.MaxVerifyAttempts();
      }

      // The OTP only proves inbox access. Also require the password the row was
      // registered with: otherwise someone who registered the victim's email first
      // (and so chose its password) gets the victim to verify an account they can
      // log in to. Wrong passwords count toward the same attempt cap as wrong OTPs.
      if (!(await bcrypt.compare(password, user.password))) {
        await this.db.update<ITB_AA_AUTH_USER>(AA_AUTH_USER_TABLE, byEmail, { verify_attempts: attempts + 1 });
        step.done("invalid password");
        throw new Exceptions.InvalidLoginCredentials();
      }

      // Dev bypass: fndom skips the real OTP send outside prod, so accept the fixed
      // code here instead of the DB-stored one, regardless of expiry state.
      const isDevBypass = this.devOtpBypass && code === DEV_OTP_BYPASS_CODE;
      if (!isDevBypass) {
        if (!user.verify_code_expires_at || Date.now() > user.verify_code_expires_at) {
          step.done("OTP expired");
          throw new Exceptions.VerifyCodeExpired();
        }
        if (sha256Hex(code) !== user.verify_code) {
          await this.db.update<ITB_AA_AUTH_USER>(AA_AUTH_USER_TABLE, byEmail, { verify_attempts: attempts + 1 });
          step.done("invalid OTP");
          throw new Exceptions.InvalidLoginCredentials();
        }
      }

      await this.db.update<ITB_AA_AUTH_USER>(AA_AUTH_USER_TABLE, byEmail, {
        email_verified: 1,
        verify_code: null,
        verify_code_expires_at: null,
        verify_attempts: 0,
        state: UserState.ACTIVE,
      });
      step.done(isDevBypass ? "email verified (dev OTP bypass)" : "email verified");
      return this.sessions.issueSession(user);
    });
  }

  /** Silently does nothing for unknown or already-verified emails (the route always answers 200). */
  async resendVerifyCode({ email, system }: AuthEmailBody): Promise<void> {
    return trace.step("AUTH", "Resending verification code", async (step) => {
      const byEmail = { email, system, record_status: RecordStatus.ACTIVE };
      const user = await this.db.findOne<ITB_AA_AUTH_USER>(AA_AUTH_USER_TABLE, byEmail, RESEND_COLUMNS);
      if (!user || user.email_verified === 1) {
        step.done("no unverified account, nothing sent");
        return;
      }

      const code = this.generateCode();
      await this.db.update<ITB_AA_AUTH_USER>(AA_AUTH_USER_TABLE, byEmail, {
        verify_code: sha256Hex(code),
        verify_code_expires_at: Date.now() + OTP_TTL_MS,
        verify_attempts: 0,
      });
      await MailerUtilities.sendMail(verificationCodeMail(email, user.username, code, OTP_TTL_MINUTES));
      step.done("new code sent");
    });
  }
}
