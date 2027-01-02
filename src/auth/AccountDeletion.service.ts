import bcrypt from "bcrypt";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { ITB_AA_AUTH_USER } from "../models/databases/tb_aa_auth_user.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { generateExternalId } from "../utils/ExternalIdUtilities.js";
import { MailerUtilities } from "../utils/MailerUtilities.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { logger } from "../utils/logging/Logger.js";
import { AA_AUTH_USER_TABLE } from "./AuthSession.service.js";
import { parseRoles, Roles } from "./Permission.js";
import { deletedPlaceholder } from "./AccountDeletion.placeholder.js";
import { CodeSubject, EMAILED_CODE_TTL_MINUTES, EmailedCodes } from "./EmailedCodes.js";
import { accountDeletionCodeMail } from "./Auth.emailTemplate.js";
import type {
  AccountAnonymisation,
  AuthAccountDeleteBody,
  AuthAccountDeleteCodeBody,
  AuthAccountDeleteCodeDto,
  AuthAccountDeletionCheckDto,
} from "./Auth.types.js";
import { anonymiseSsApiKeys } from "../ss-api-key/SsApiKey.service.js";
import { anonymiseApplePay } from "../applepay/ApplePay.service.js";
import { anonymiseCameraDevices, CameraService } from "../camera/Camera.service.js";
import { anonymiseHouseLayouts } from "../house/HouseLayout.service.js";
import { anonymiseHouseShares } from "../house/HouseShare.service.js";
import {
  anonymiseGuestbooks,
  guestbookDeletionImpact,
  removeIfUnmanaged,
} from "../guestbook/GuestbookAdmin.service.js";
import type { GuestbookRelay } from "../guestbook/Guestbook.relay.js";
import { anonymiseAnalyticsEvents } from "../analytics/AnalyticsDashboard.service.js";
import { anonymiseLtaAuthor } from "../lta/Lta.service.js";

/** Not a bcrypt hash, so no password ever matches it. */
export const DELETED_PASSWORD = "!deleted";
/** `created_by` of rows no person made: never rewritten, whatever an account is called. */
const SYSTEM_AUTHOR = "SYSTEM";
const NO_ROLES = "[]";

const DELETION_COLUMNS = [
  "id",
  "external_id",
  "username",
  "email",
  "email_verified",
  "password",
  "system",
  "roles",
  "created_dt",
  "username_system",
] as const;

type DeletionUser = Pick<ITB_AA_AUTH_USER, (typeof DELETION_COLUMNS)[number]>;

/** What holds a deleted user's live connections, closed once the deletion is committed. */
export interface AccountLiveConnections {
  camera?: Pick<CameraService, "disconnectUser">;
  guestbooks?: Pick<GuestbookRelay, "closeRoom">;
}

export interface AccountDeletionOptions {
  now?: () => number;
  generateId?: () => string;
  codes?: EmailedCodes;
}

/** A code is tied to the session that asked for it and the address it was sent to. */
const codeFor = (userId: number, sessionToken: string, email: string): CodeSubject => ({
  key: String(userId),
  boundTo: [sessionToken, email],
});

/** What is left to do once the transaction has committed. */
interface Deletion {
  target: AccountAnonymisation;
  externalId: string;
  closedGuestbooks: number[];
  /** Left to someone else, who may have been deleting their account at the same moment. */
  sharedGuestbooks: number[];
}

const verifiedEmailOf = (user: Pick<ITB_AA_AUTH_USER, "email" | "email_verified">): string | null =>
  user.email_verified === 1 && user.email ? user.email.trim().toLowerCase() : null;

/**
 * "Delete my account": the rows stay, made anonymous, so amounts and counts survive while nothing names the
 * person, and the email and username are free again. One transaction; each module rewrites its own tables.
 * The external id is kept: logs and analytics hold nothing else, and it now leads nowhere.
 */
export class AccountDeletionService {
  private readonly now: () => number;
  private readonly generateId: () => string;
  private readonly codes: EmailedCodes;

  constructor(
    private db: KnexSqlUtilities,
    private live: AccountLiveConnections = {},
    {
      now = Date.now,
      generateId = generateExternalId,
      codes = new EmailedCodes("AccountDeletion"),
    }: AccountDeletionOptions = {},
  ) {
    this.now = now;
    this.generateId = generateId;
    this.codes = codes;
  }

  /** What the user should know before deleting: the guestbooks it reaches, and their secret notes. */
  async check(userId: number): Promise<AuthAccountDeletionCheckDto> {
    const user = await this.db.findOne<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { id: userId, record_status: RecordStatus.ACTIVE },
      ["email", "email_verified"],
    );
    if (!user) throw new Exceptions.NotFound("Account not found");
    const email = verifiedEmailOf(user);
    const emailStillInUse = !!email && (await this.isEmailInUseElsewhere(this.db, userId, email));
    return { guestbooks: await guestbookDeletionImpact(this.db, { userId, email, emailStillInUse }) };
  }

  /** The first step: with the right password, emails the code that deleting also needs. */
  async sendCode(
    userId: number,
    { password }: AuthAccountDeleteCodeBody,
    sessionToken: string,
  ): Promise<AuthAccountDeleteCodeDto> {
    const user = await this.db.findOne<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { id: userId, record_status: RecordStatus.ACTIVE },
      DELETION_COLUMNS,
    );
    if (!user) throw new Exceptions.NotFound("Account not found");
    const email = await this.requireDeletable(user, password);
    const sent = await this.codes.send(codeFor(userId, sessionToken, email), user.external_id!, (code) =>
      MailerUtilities.sendMail(accountDeletionCodeMail(email, user.username, code, EMAILED_CODE_TTL_MINUTES)),
    );
    return { sent: true, ...sent };
  }

  /** Needs the account password and the emailed code. An OWNER account can't be deleted (403). */
  async delete(userId: number, { password, code }: AuthAccountDeleteBody, sessionToken: string): Promise<void> {
    const deletion = await this.db.transaction(async (tx): Promise<Deletion | null> => {
      // locked first: a second submit waits here, then finds nothing left to delete
      const user = await tx.findOneForUpdate<ITB_AA_AUTH_USER>(
        AA_AUTH_USER_TABLE,
        { id: userId, record_status: RecordStatus.ACTIVE },
        DELETION_COLUMNS,
      );
      if (!user) return null;
      const email = await this.requireDeletable(user, password);
      // last, so that nothing else wrong spends a try or the code
      this.codes.use(codeFor(userId, sessionToken, email), code);
      return this.anonymise(tx, user);
    });
    if (deletion) await this.afterCommit(deletion);
  }

  /**
   * Not an owner, the right password, and an address to send the code to (there is no deleting without
   * one). Returns that address.
   */
  private async requireDeletable(user: DeletionUser, password: string): Promise<string> {
    if (parseRoles(user.roles).includes(Roles.OWNER)) {
      throw new Exceptions.ForbiddenAccess("An owner account can't be deleted");
    }
    if (!(await bcrypt.compare(password, user.password))) throw new Exceptions.InvalidLoginCredentials();
    const email = verifiedEmailOf(user);
    if (!email) throw new Exceptions.NoVerifiedEmail();
    return email;
  }

  private async anonymise(tx: KnexSqlUtilities, user: DeletionUser): Promise<Deletion> {
    const now = this.now();
    const userId = user.id!;
    const externalId = user.external_id ?? this.generateId();
    const target: AccountAnonymisation = { userId, placeholder: deletedPlaceholder(now, externalId), now };
    const email = verifiedEmailOf(user);

    await anonymiseSsApiKeys(tx, target);
    await anonymiseApplePay(tx, target);
    await anonymiseCameraDevices(tx, target);
    await anonymiseHouseLayouts(tx, target);
    await anonymiseHouseShares(tx, target);
    const guestbooks = await anonymiseGuestbooks(tx, {
      ...target,
      email,
      emailStillInUse: !!email && (await this.isEmailInUseElsewhere(tx, userId, email)),
    });
    await anonymiseAnalyticsEvents(tx, {
      externalId,
      username: user.username,
      system: user.system,
      createdDt: Number(user.created_dt),
    });
    if (await this.isAuthorNameOnlyTheirs(tx, user)) {
      await anonymiseLtaAuthor(tx, user.username, target.placeholder);
      await this.anonymiseUserAuthor(tx, user.username, target.placeholder);
    }
    // the user's own rows last
    await this.anonymiseLapsedSignUps(tx, user, now);
    await this.anonymiseUser(tx, user, externalId, now);

    return { target, externalId, closedGuestbooks: guestbooks.deleted, sharedGuestbooks: guestbooks.leftToOthers };
  }

  /** Another active account (of another system) that has verified the same email. */
  private async isEmailInUseElsewhere(tx: KnexSqlUtilities, userId: number, email: string): Promise<boolean> {
    const rows = await tx.find<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { email, record_status: RecordStatus.ACTIVE },
      { columns: ["id", "email", "email_verified"] },
    );
    return rows.some((row) => row.id !== userId && verifiedEmailOf(row) === email);
  }

  /** `created_by` holds a bare username: it is left alone when it could mean someone else. */
  private async isAuthorNameOnlyTheirs(tx: KnexSqlUtilities, user: DeletionUser): Promise<boolean> {
    if (user.username.toUpperCase() === SYSTEM_AUTHOR) return false;
    const namesakes = await tx.find<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { username: user.username, record_status: RecordStatus.ACTIVE },
      { columns: ["id", "username"] },
    );
    const name = user.username.toLowerCase();
    return !namesakes.some((row) => row.id !== user.id && row.username.toLowerCase() === name);
  }

  /**
   * `created_by` on user rows. Written row by row by id: an UPDATE filtered on it would lock every user
   * until the commit.
   */
  private async anonymiseUserAuthor(tx: KnexSqlUtilities, username: string, placeholder: string): Promise<void> {
    const rows = await tx.find<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { created_by: username },
      { columns: ["id", "created_by"] },
    );
    for (const row of rows.filter((r) => r.created_by === username)) {
      await tx.updateMany<ITB_AA_AUTH_USER>(AA_AUTH_USER_TABLE, { id: row.id }, { created_by: placeholder });
    }
  }

  /**
   * Sign-ups that lapsed unverified are soft-deleted rows still holding what was typed: found by the same
   * email, or by the same username (a mistyped email). The one place a soft-deleted user row is written
   * (CODING_STYLE §7): each keeps its own external id.
   */
  private async anonymiseLapsedSignUps(tx: KnexSqlUtilities, user: DeletionUser, now: number): Promise<void> {
    const columns = ["id", "external_id", "email", "system", "username_system"];
    const lapsed = (where: Partial<ITB_AA_AUTH_USER>) =>
      tx.find<ITB_AA_AUTH_USER>(AA_AUTH_USER_TABLE, { ...where, record_status: RecordStatus.DELETED }, { columns });
    // the collation also matches accents and the like: both are compared again here
    const email = user.email?.toLowerCase();
    const sameEmail = email
      ? (await lapsed({ email: user.email, system: user.system })).filter((row) => row.email?.toLowerCase() === email)
      : [];
    const sameName = (await lapsed({ username_system: user.username_system, email_verified: 0 })).filter(
      (row) => row.username_system === user.username_system,
    );
    const rows = new Map([...sameEmail, ...sameName].map((row) => [row.id, row]));
    for (const row of rows.values()) {
      await this.anonymiseUser(tx, row, row.external_id ?? this.generateId(), now);
    }
  }

  private async anonymiseUser(
    tx: KnexSqlUtilities,
    user: Pick<ITB_AA_AUTH_USER, "id" | "external_id" | "system">,
    externalId: string,
    now: number,
  ): Promise<void> {
    const placeholder = deletedPlaceholder(now, externalId);
    await tx.updateMany<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { id: user.id },
      {
        username: placeholder,
        email: placeholder,
        username_system: `${placeholder}_${user.system}`,
        password: DELETED_PASSWORD,
        verify_code: null,
        verify_code_expires_at: null,
        verify_attempts: 0,
        token: null,
        country: null,
        pfp_picture_blob: null,
        last_logged_in_dt: null,
        roles: NO_ROLES,
        record_status: RecordStatus.DELETED,
        // only when missing: an external id never changes
        ...(user.external_id ? {} : { external_id: externalId }),
      },
    );
  }

  /** After the commit: the account is gone, so a failure here is only logged. */
  private async afterCommit({ target, externalId, closedGuestbooks, sharedGuestbooks }: Deletion): Promise<void> {
    const attempt = async (step: () => unknown) => {
      try {
        await step();
      } catch (err) {
        logger.warn("AccountDeletionService.afterCommit", `Cleanup for user ${externalId} failed: ${toMessage(err)}`);
      }
    };
    await attempt(() => this.live.camera?.disconnectUser(target.userId));
    for (const eventId of closedGuestbooks) await attempt(() => this.live.guestbooks?.closeRoom(eventId));
    for (const eventId of sharedGuestbooks) {
      await attempt(async () => {
        if (await removeIfUnmanaged(this.db, eventId, target)) this.live.guestbooks?.closeRoom(eventId);
      });
    }
  }
}
