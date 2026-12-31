import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { ITB_AA_AUTH_USER } from "../models/databases/tb_aa_auth_user.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { Time } from "../constants/Time.js";
import { IS_DEV } from "../config/env.js";
import { MailerUtilities } from "../utils/MailerUtilities.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { logger } from "../utils/logging/Logger.js";
import { AA_AUTH_USER_TABLE } from "./AuthSession.service.js";
import { DEV_OTP_BYPASS_CODE, generateOtp, MAX_VERIFY_ATTEMPTS } from "./AuthRegistration.service.js";
import { adminStepUpCodeMail } from "./Auth.emailTemplate.js";
import { signStepUpToken, STEP_UP_TTL_MS } from "./AdminStepUp.js";
import { AuthStepUpCodeSentDto, AuthStepUpTokenDto } from "./Auth.types.js";

export const STEP_UP_CODE_TTL_MINUTES = 10;
export const STEP_UP_CODE_TTL_MS = STEP_UP_CODE_TTL_MINUTES * Time.MINUTE_MS;
export const STEP_UP_COOLDOWN_MS = Time.MINUTE_MS;

interface PendingCode {
  codeHash: string;
  sessionHash: string;
  expiresAt: number;
  attempts: number;
  sentAt: number;
}

export interface AdminStepUpOptions {
  /** Send no email and accept `DEV_OTP_BYPASS_CODE`. Defaults to `IS_DEV`. */
  devBypass?: boolean;
  generateCode?: () => string;
  now?: () => number;
}

/**
 * The emailed code behind the admin step-up. Codes live in memory, one per user (the API runs as one
 * process): a restart only means asking for a new code. The controller enforces the OWNER role.
 */
export class AdminStepUpService {
  private readonly pending = new Map<number, PendingCode>();
  private readonly devBypass: boolean;
  private readonly generateCode: () => string;
  private readonly now: () => number;

  constructor(
    private db: KnexSqlUtilities,
    { devBypass = IS_DEV, generateCode = generateOtp, now = () => Date.now() }: AdminStepUpOptions = {},
  ) {
    this.devBypass = devBypass;
    this.generateCode = generateCode;
    this.now = now;
  }

  /** Emails a new code, replacing any earlier one. If it can't be sent, the earlier one stays as it was. */
  async requestCode(userId: number, sessionToken: string): Promise<AuthStepUpCodeSentDto> {
    const now = this.now();
    const previous = this.pending.get(userId);
    if (previous && now - previous.sentAt < STEP_UP_COOLDOWN_MS) throw new Exceptions.StepUpCooldown();

    const code = this.generateCode();
    const entry: PendingCode = {
      codeHash: sha256Hex(code),
      sessionHash: sha256Hex(sessionToken),
      expiresAt: now + STEP_UP_CODE_TTL_MS,
      attempts: 0,
      sentAt: now,
    };
    // Stored before anything is awaited, so two quick requests can't both send.
    this.pending.set(userId, entry);
    try {
      if (!this.devBypass) await this.mail(userId, code);
    } catch (error) {
      if (this.pending.get(userId) === entry) {
        if (previous) this.pending.set(userId, previous);
        else this.pending.delete(userId);
      }
      throw error;
    }
    return { sent: true, resendInSeconds: STEP_UP_COOLDOWN_MS / Time.SECOND_MS };
  }

  /** A right code is used up and answered with the step-up token; five wrong ones kill it. */
  verifyCode(userId: number, sessionToken: string, code: string): AuthStepUpTokenDto {
    if (!(this.devBypass && code === DEV_OTP_BYPASS_CODE)) this.checkCode(userId, sessionToken, code);
    this.pending.delete(userId);
    return { token: signStepUpToken(userId, sessionToken), expiresAt: this.now() + STEP_UP_TTL_MS };
  }

  private checkCode(userId: number, sessionToken: string, code: string): void {
    const entry = this.pending.get(userId);
    const isLive = entry && this.now() <= entry.expiresAt && entry.sessionHash === sha256Hex(sessionToken);
    if (!entry || !isLive) throw new Exceptions.VerifyCodeExpired();
    if (entry.attempts >= MAX_VERIFY_ATTEMPTS) throw new Exceptions.MaxVerifyAttempts();
    if (sha256Hex(code) === entry.codeHash) return;

    entry.attempts += 1;
    if (entry.attempts >= MAX_VERIFY_ATTEMPTS) throw new Exceptions.MaxVerifyAttempts();
    throw new Exceptions.InvalidStepUpCode();
  }

  private async mail(userId: number, code: string): Promise<void> {
    const user = await this.db.findOne<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { id: userId, record_status: RecordStatus.ACTIVE },
      ["email"],
    );
    if (!user?.email) throw new Exceptions.StepUpNoEmail();
    try {
      await MailerUtilities.sendMail(adminStepUpCodeMail(user.email, code, STEP_UP_CODE_TTL_MINUTES));
    } catch (error) {
      logger.error("AdminStepUpService.requestCode", `Failed to send the code to user ${userId}: ${toMessage(error)}`);
      throw Object.assign(new Exceptions.StepUpSendFailed(), { cause: error });
    }
  }
}
