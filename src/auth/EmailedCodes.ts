import { Exceptions } from "../exceptions/AppExceptions.js";
import { Time } from "../constants/Time.js";
import { IS_DEV } from "../config/env.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { logger } from "../utils/logging/Logger.js";
import { DEV_OTP_BYPASS_CODE, generateOtp, MAX_VERIFY_ATTEMPTS } from "./AuthRegistration.service.js";

export const EMAILED_CODE_TTL_MINUTES = 10;
export const EMAILED_CODE_TTL_MS = EMAILED_CODE_TTL_MINUTES * Time.MINUTE_MS;
export const EMAILED_CODE_COOLDOWN_MS = Time.MINUTE_MS;

interface PendingCode {
  codeHash: string;
  /** Hash of what it was asked for with: a session and an address. */
  boundTo: string;
  expiresAt: number;
  attempts: number;
  sentAt: number;
}

export interface EmailedCodeOptions {
  /** Send no email and accept `DEV_OTP_BYPASS_CODE`, as the admin step-up does. Defaults to `IS_DEV`. */
  devBypass?: boolean;
  generateCode?: () => string;
  now?: () => number;
}

/** What one code is for. */
export interface CodeSubject {
  /** One code is pending per key. */
  key: string;
  /** The code only works while this is still the same (session, address). */
  boundTo: readonly string[];
}

/**
 * 6-digit codes emailed to confirm one thing (10 minutes, 5 tries, one a minute). They live in memory (the API
 * runs as one process): a restart only means asking for a new one. Only their hashes are kept, and they are
 * never logged.
 */
export class EmailedCodes {
  private readonly pending = new Map<string, PendingCode>();
  private readonly devBypass: boolean;
  private readonly generateCode: () => string;
  private readonly now: () => number;

  constructor(
    private readonly logTag: string,
    { devBypass = IS_DEV, generateCode = generateOtp, now = () => Date.now() }: EmailedCodeOptions = {},
  ) {
    this.devBypass = devBypass;
    this.generateCode = generateCode;
    this.now = now;
  }

  /**
   * Has `deliver` email a new code, replacing any earlier one. If it can't be sent, the earlier one stays as
   * it was (502). `externalId` names the user in the log.
   */
  async send(
    { key, boundTo }: CodeSubject,
    externalId: string,
    deliver: (code: string) => Promise<void>,
  ): Promise<{ resendInSeconds: number }> {
    const now = this.now();
    const previous = this.pending.get(key);
    if (previous && now - previous.sentAt < EMAILED_CODE_COOLDOWN_MS) throw new Exceptions.StepUpCooldown();

    const code = this.generateCode();
    const entry: PendingCode = {
      codeHash: sha256Hex(code),
      boundTo: sha256Hex(boundTo.join("\n")),
      expiresAt: now + EMAILED_CODE_TTL_MS,
      attempts: 0,
      sentAt: now,
    };
    // Stored before anything is awaited, so two quick requests can't both send.
    this.pending.set(key, entry);
    try {
      if (!this.devBypass) await deliver(code);
    } catch (error) {
      if (this.pending.get(key) === entry) {
        if (previous) this.pending.set(key, previous);
        else this.pending.delete(key);
      }
      logger.error(this.logTag, `Failed to send the code to user ${externalId} (${toMessage(error)})`);
      throw Object.assign(new Exceptions.StepUpSendFailed(), { cause: error });
    }
    return { resendInSeconds: EMAILED_CODE_COOLDOWN_MS / Time.SECOND_MS };
  }

  /** A right code is used up; five wrong ones kill it. Throws unless it was right. */
  use({ key, boundTo }: CodeSubject, code: string): void {
    if (!(this.devBypass && code === DEV_OTP_BYPASS_CODE)) this.check(this.pending.get(key), boundTo, code);
    this.pending.delete(key);
  }

  private check(entry: PendingCode | undefined, boundTo: readonly string[], code: string): void {
    if (!entry || this.now() > entry.expiresAt || entry.boundTo !== sha256Hex(boundTo.join("\n"))) {
      throw new Exceptions.VerifyCodeExpired();
    }
    if (entry.attempts >= MAX_VERIFY_ATTEMPTS) throw new Exceptions.MaxVerifyAttempts();
    if (sha256Hex(code) === entry.codeHash) return;

    entry.attempts += 1;
    if (entry.attempts >= MAX_VERIFY_ATTEMPTS) throw new Exceptions.MaxVerifyAttempts();
    throw new Exceptions.InvalidStepUpCode();
  }
}
