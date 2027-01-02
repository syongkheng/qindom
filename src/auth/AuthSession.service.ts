import bcrypt from "bcrypt";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { ITB_AA_AUTH_USER } from "../models/databases/tb_aa_auth_user.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { MailerUtilities } from "../utils/MailerUtilities.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { generateExternalId } from "../utils/ExternalIdUtilities.js";
import { signToken, verifyToken } from "../token/Token.service.js";
import { parseRoles } from "./Permission.js";
import { passwordChangedMail } from "./Auth.emailTemplate.js";
import {
  AuthConsentBody,
  AuthIssuedSession,
  AuthLoginBody,
  AuthPasswordUpdateBody,
  AuthPasswordValidityDto,
  UserState,
} from "./Auth.types.js";
import { logger } from "../utils/logging/Logger.js";

export const AA_AUTH_USER_TABLE = "tb_aa_auth_user";
export const BCRYPT_SALT_ROUNDS = 10;

/** Columns `issueSession` needs. */
export const SESSION_COLUMNS = [
  "id",
  "external_id",
  "username",
  "system",
  "roles",
  "last_logged_in_dt",
  "consent_dt",
] as const;
const LOGIN_COLUMNS = [...SESSION_COLUMNS, "password", "email_verified"];
const PASSWORD_UPDATE_COLUMNS = [...SESSION_COLUMNS, "password", "email"];

type SessionUser = Pick<ITB_AA_AUTH_USER, (typeof SESSION_COLUMNS)[number]>;

/** Logins, session tokens and password changes for `tb_aa_auth_user`. */
export class AuthSessionService {
  constructor(
    private db: KnexSqlUtilities,
    private nextExternalId: () => string = generateExternalId,
  ) {}

  async login({ email, password, system }: AuthLoginBody): Promise<AuthIssuedSession> {
    const user = await this.db.findOne<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { email, system, record_status: RecordStatus.ACTIVE },
      LOGIN_COLUMNS,
    );
    if (!user) {
      throw new Exceptions.InvalidLoginCredentials();
    }
    if (!(await bcrypt.compare(password, user.password))) {
      throw new Exceptions.InvalidLoginCredentials();
    }
    if (user.email_verified !== 1) {
      logger.warn("AuthSessionService.login", `Unverified login attempt for user ${user.external_id}`);
      throw new Exceptions.EmailNotVerified();
    }

    return this.issueSession(user);
  }

  /**
   * Signs a new JWT and stores it as the user's only valid token (MandatoryTokenFilter rejects any
   * cookie whose token != tb_aa_auth_user.token), so issuing a session revokes every other one.
   * Written by `{ id, record_status: ACTIVE }`: soft-deleted rows sharing the `username_system` never get it.
   * A row without an external id (inserted by the old code during a deploy) is given one here.
   */
  async issueSession(user: SessionUser): Promise<AuthIssuedSession> {
    const roles = parseRoles(user.roles);
    const externalId = user.external_id ?? this.nextExternalId();
    const token = signToken({
      id: externalId,
      username: user.username,
      system: user.system,
      roles,
      lastLoggedInDt: user.last_logged_in_dt,
    });
    await this.db.update<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { id: user.id, record_status: RecordStatus.ACTIVE },
      {
        token,
        last_logged_in_dt: Date.now(),
        state: UserState.ACTIVE,
        // only when missing: an external id never changes
        ...(user.external_id ? {} : { external_id: externalId }),
      },
    );
    return { token, session: { username: user.username, roles, consented: user.consent_dt != null } };
  }

  async hasConsented(userId: number): Promise<boolean> {
    const user = await this.db.findOne<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { id: userId, record_status: RecordStatus.ACTIVE },
      ["consent_dt"],
    );
    return user?.consent_dt != null;
  }

  /** For accounts made before consent was recorded. The first record stays: a repeat changes nothing. */
  async recordConsent(userId: number, { consentVersion }: AuthConsentBody): Promise<void> {
    if (await this.hasConsented(userId)) return;
    await this.db.update<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { id: userId, record_status: RecordStatus.ACTIVE },
      { consent_dt: Date.now(), consent_version: consentVersion },
    );
  }

  /**
   * Logout-side revocation: clears the stored token so the cookie can't be replayed. Only when the cookie
   * holds the stored token: an old one must not sign out a later session, or whoever has taken a deleted
   * account's username since.
   * Best-effort and never throws: an invalid/expired/forged token means there is nothing to
   * revoke, and a DB failure must not stop logout from clearing the cookies.
   */
  async invalidateSession(token: string): Promise<void> {
    let decoded;
    try {
      decoded = verifyToken(token);
    } catch {
      return;
    }
    try {
      await this.db.update<ITB_AA_AUTH_USER>(
        AA_AUTH_USER_TABLE,
        { username_system: `${decoded.username}_${decoded.system}`, token, record_status: RecordStatus.ACTIVE },
        { token: "" },
      );
    } catch (err) {
      logger.warn("AuthSessionService.invalidateSession", `Token revocation failed: ${toMessage(err)}`);
    }
  }

  async validatePassword(userId: number, password: string): Promise<AuthPasswordValidityDto> {
    const user = await this.db.findOne<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { id: userId, record_status: RecordStatus.ACTIVE },
      ["id", "password"],
    );
    if (!user) throw new Exceptions.InvalidLoginCredentials();
    const isValid = await bcrypt.compare(password, user.password);

    return { isValid };
  }

  /**
   * Requires the current password (a session cookie alone must not be enough), then rotates the
   * token so every other session drops. Returns the new token for the caller's cookie.
   */
  async updatePassword(
    userId: number,
    { currentPassword, newPassword }: AuthPasswordUpdateBody,
  ): Promise<{ token: string }> {
    const user = await this.db.findOne<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { id: userId, record_status: RecordStatus.ACTIVE },
      PASSWORD_UPDATE_COLUMNS,
    );
    if (!user) throw new Exceptions.InvalidLoginCredentials();
    if (!(await bcrypt.compare(currentPassword, user.password))) {
      throw new Exceptions.InvalidLoginCredentials();
    }

    const hashedPassword = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);
    await this.db.update<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { id: user.id, record_status: RecordStatus.ACTIVE },
      { password: hashedPassword },
    );
    const { token } = await this.issueSession(user);

    const { email } = user;
    if (email) {
      // Fire-and-forget: a mail failure must not fail the change.
      MailerUtilities.sendMail(passwordChangedMail(email, user.username)).catch(() => {
        logger.warn(
          "AuthSessionService.updatePassword",
          `Failed to send password-change notice to user ${user.external_id}`,
        );
      });
    }
    return { token };
  }
}
