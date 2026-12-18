import bcrypt from "bcrypt";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { ITB_AA_AUTH_USER } from "../models/databases/tb_aa_auth_user.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { MailerUtilities } from "../utils/MailerUtilities.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { maskEmail } from "../utils/logging/LogSanitizer.js";
import { signToken, verifyToken } from "../token/Token.service.js";
import { parseRoles } from "./Permission.js";
import { passwordChangedMail } from "./Auth.emailTemplate.js";
import {
  AuthIssuedSession,
  AuthLoginBody,
  AuthPasswordUpdateBody,
  AuthPasswordValidityDto,
  UserState,
} from "./Auth.types.js";
import { trace } from "../utils/logging/Trace.js";
import { logger } from "../utils/logging/Logger.js";

export const AA_AUTH_USER_TABLE = "tb_aa_auth_user";
export const BCRYPT_SALT_ROUNDS = 10;

/** Columns `issueSession` needs. */
export const SESSION_COLUMNS = ["id", "username", "system", "roles", "last_logged_in_dt"] as const;
const LOGIN_COLUMNS = [...SESSION_COLUMNS, "password", "email_verified"];
const PASSWORD_UPDATE_COLUMNS = [...SESSION_COLUMNS, "password", "email"];

type SessionUser = Pick<ITB_AA_AUTH_USER, (typeof SESSION_COLUMNS)[number]>;

/** Logins, session tokens and password changes for `tb_aa_auth_user`. */
export class AuthSessionService {
  constructor(private db: KnexSqlUtilities) {}

  async login({ email, password, system }: AuthLoginBody): Promise<AuthIssuedSession> {
    return trace.step("AUTH", "Authenticating user", async (step) => {
      const user = await this.db.findOne<ITB_AA_AUTH_USER>(
        AA_AUTH_USER_TABLE,
        { email, system, record_status: RecordStatus.ACTIVE },
        LOGIN_COLUMNS,
      );
      if (!user) {
        step.done("user not found");
        throw new Exceptions.InvalidLoginCredentials();
      }
      if (!(await bcrypt.compare(password, user.password))) {
        step.done("invalid password");
        throw new Exceptions.InvalidLoginCredentials();
      }
      if (user.email_verified !== 1) {
        step.done("email not verified");
        logger.warn("AuthSessionService.login", `Unverified login attempt for ${maskEmail(email)}`);
        throw new Exceptions.EmailNotVerified();
      }
      step.done("authenticated");
      return this.issueSession(user);
    });
  }

  /**
   * Signs a new JWT and stores it as the user's only valid token (MandatoryTokenFilter rejects any
   * cookie whose token != tb_aa_auth_user.token), so issuing a session revokes every other one.
   * Written by `{ id, record_status: ACTIVE }`: soft-deleted rows sharing the `username_system` never get it.
   */
  async issueSession(user: SessionUser): Promise<AuthIssuedSession> {
    const roles = parseRoles(user.roles);
    const token = signToken({
      id: user.id!,
      username: user.username,
      system: user.system,
      roles,
      lastLoggedInDt: user.last_logged_in_dt,
    });
    await this.db.update<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { id: user.id, record_status: RecordStatus.ACTIVE },
      { token, last_logged_in_dt: Date.now(), state: UserState.ACTIVE },
    );
    return { token, session: { username: user.username, roles } };
  }

  /**
   * Logout-side revocation: clears the stored token so the cookie can't be replayed.
   * Best-effort and never throws: an invalid/expired/forged token means there is nothing to
   * revoke, and a DB failure must not stop logout from clearing the cookies.
   */
  invalidateSession(token: string): Promise<void> {
    return trace.step("AUTH", "Revoking session token", async (step) => {
      let decoded;
      try {
        decoded = verifyToken(token);
      } catch {
        step.done("no valid token, nothing to revoke");
        return;
      }
      try {
        await this.db.update<ITB_AA_AUTH_USER>(
          AA_AUTH_USER_TABLE,
          { username_system: `${decoded.username}_${decoded.system}`, record_status: RecordStatus.ACTIVE },
          { token: "" },
        );
        step.done("token revoked");
      } catch (err) {
        step.done("revocation failed");
        logger.warn("AuthSessionService.invalidateSession", `Token revocation failed: ${toMessage(err)}`);
      }
    });
  }

  validatePassword(userId: number, password: string): Promise<AuthPasswordValidityDto> {
    return trace.step("SERVICE", "Validating password", async (step) => {
      const user = await this.db.findOne<ITB_AA_AUTH_USER>(
        AA_AUTH_USER_TABLE,
        { id: userId, record_status: RecordStatus.ACTIVE },
        ["id", "password"],
      );
      if (!user) throw new Exceptions.InvalidLoginCredentials();
      const isValid = await bcrypt.compare(password, user.password);
      step.done(isValid ? "valid" : "invalid");
      return { isValid };
    });
  }

  /**
   * Requires the current password (a session cookie alone must not be enough), then rotates the
   * token so every other session drops. Returns the new token for the caller's cookie.
   */
  async updatePassword(
    userId: number,
    { currentPassword, newPassword }: AuthPasswordUpdateBody,
  ): Promise<{ token: string }> {
    return trace.step("SERVICE", "Updating password", async (step) => {
      const user = await this.db.findOne<ITB_AA_AUTH_USER>(
        AA_AUTH_USER_TABLE,
        { id: userId, record_status: RecordStatus.ACTIVE },
        PASSWORD_UPDATE_COLUMNS,
      );
      if (!user) throw new Exceptions.InvalidLoginCredentials();
      if (!(await bcrypt.compare(currentPassword, user.password))) {
        step.done("current password incorrect");
        throw new Exceptions.InvalidLoginCredentials();
      }

      const hashedPassword = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);
      await this.db.update<ITB_AA_AUTH_USER>(
        AA_AUTH_USER_TABLE,
        { id: user.id, record_status: RecordStatus.ACTIVE },
        { password: hashedPassword },
      );
      const { token } = await this.issueSession(user);
      step.done("password updated, token rotated");

      const { email } = user;
      if (email) {
        // Fire-and-forget: a mail failure must not fail the change.
        MailerUtilities.sendMail(passwordChangedMail(email, user.username)).catch(() => {
          logger.warn(
            "AuthSessionService.updatePassword",
            `Failed to send password-change notification to ${maskEmail(email)}`,
          );
        });
      }
      return { token };
    });
  }
}
