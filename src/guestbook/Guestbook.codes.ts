import { Exceptions } from "../exceptions/AppExceptions.js";
import { Time } from "../constants/Time.js";
import { IS_DEV } from "../config/env.js";
import { MailerUtilities } from "../utils/MailerUtilities.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { logger } from "../utils/logging/Logger.js";
import { DEV_OTP_BYPASS_CODE, generateOtp, MAX_VERIFY_ATTEMPTS } from "../auth/AuthRegistration.service.js";
import { notesCodeMail } from "./Guestbook.emailTemplate.js";
import type { UnlockBinding } from "./Guestbook.notes.js";

export const NOTES_CODE_TTL_MINUTES = 10;
export const NOTES_CODE_TTL_MS = NOTES_CODE_TTL_MINUTES * Time.MINUTE_MS;
export const NOTES_CODE_COOLDOWN_MS = Time.MINUTE_MS;

interface PendingCode {
  codeHash: string;
  /** The session and couple email it was asked for with. */
  boundTo: string;
  expiresAt: number;
  attempts: number;
  sentAt: number;
}

export interface NoteCodeOptions {
  /** Send no email and accept `DEV_OTP_BYPASS_CODE`, as the admin step-up does. Defaults to `IS_DEV`. */
  devBypass?: boolean;
  generateCode?: () => string;
  now?: () => number;
}

const keyOf = ({ userId, eventId }: UnlockBinding) => `${userId}:${eventId}`;
const boundTo = ({ sessionToken, coupleEmail }: UnlockBinding) => sha256Hex(`${sessionToken}\n${coupleEmail}`);

/**
 * The code emailed to the couple to open their secret notes. Codes live in memory, one per account and
 * guestbook (the API runs as one process): a restart only means asking for a new one. The caller checks
 * that the account is the couple.
 */
export class NoteCodes {
  private readonly pending = new Map<string, PendingCode>();
  private readonly devBypass: boolean;
  private readonly generateCode: () => string;
  private readonly now: () => number;

  constructor({ devBypass = IS_DEV, generateCode = generateOtp, now = () => Date.now() }: NoteCodeOptions = {}) {
    this.devBypass = devBypass;
    this.generateCode = generateCode;
    this.now = now;
  }

  /** Emails a new code, replacing any earlier one. If it can't be sent, the earlier one stays as it was. */
  async send(binding: UnlockBinding, title: string): Promise<{ resendInSeconds: number }> {
    const now = this.now();
    const key = keyOf(binding);
    const previous = this.pending.get(key);
    if (previous && now - previous.sentAt < NOTES_CODE_COOLDOWN_MS) throw new Exceptions.StepUpCooldown();

    const code = this.generateCode();
    const entry: PendingCode = {
      codeHash: sha256Hex(code),
      boundTo: boundTo(binding),
      expiresAt: now + NOTES_CODE_TTL_MS,
      attempts: 0,
      sentAt: now,
    };
    // Stored before anything is awaited, so two quick requests can't both send.
    this.pending.set(key, entry);
    try {
      if (!this.devBypass) {
        await MailerUtilities.sendMail(notesCodeMail(binding.coupleEmail, title, code, NOTES_CODE_TTL_MINUTES));
      }
    } catch (error) {
      if (this.pending.get(key) === entry) {
        if (previous) this.pending.set(key, previous);
        else this.pending.delete(key);
      }
      logger.error(
        "Guestbook.NoteCodes",
        `Failed to send the code to user ${binding.externalId} (${toMessage(error)})`,
      );
      throw Object.assign(new Exceptions.StepUpSendFailed(), { cause: error });
    }
    return { resendInSeconds: NOTES_CODE_COOLDOWN_MS / Time.SECOND_MS };
  }

  /** A right code is used up; five wrong ones kill it. Throws unless it was right. */
  use(binding: UnlockBinding, code: string): void {
    const key = keyOf(binding);
    if (!(this.devBypass && code === DEV_OTP_BYPASS_CODE)) this.check(this.pending.get(key), binding, code);
    this.pending.delete(key);
  }

  private check(entry: PendingCode | undefined, binding: UnlockBinding, code: string): void {
    if (!entry || this.now() > entry.expiresAt || entry.boundTo !== boundTo(binding)) {
      throw new Exceptions.VerifyCodeExpired();
    }
    if (entry.attempts >= MAX_VERIFY_ATTEMPTS) throw new Exceptions.MaxVerifyAttempts();
    if (sha256Hex(code) === entry.codeHash) return;

    entry.attempts += 1;
    if (entry.attempts >= MAX_VERIFY_ATTEMPTS) throw new Exceptions.MaxVerifyAttempts();
    throw new Exceptions.InvalidStepUpCode();
  }
}
