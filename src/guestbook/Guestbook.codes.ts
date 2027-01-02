import { MailerUtilities } from "../utils/MailerUtilities.js";
import {
  CodeSubject,
  EMAILED_CODE_COOLDOWN_MS,
  EMAILED_CODE_TTL_MINUTES,
  EMAILED_CODE_TTL_MS,
  EmailedCodeOptions,
  EmailedCodes,
} from "../auth/EmailedCodes.js";
import { notesCodeMail } from "./Guestbook.emailTemplate.js";
import type { UnlockBinding } from "./Guestbook.notes.js";

export const NOTES_CODE_TTL_MINUTES = EMAILED_CODE_TTL_MINUTES;
export const NOTES_CODE_TTL_MS = EMAILED_CODE_TTL_MS;
export const NOTES_CODE_COOLDOWN_MS = EMAILED_CODE_COOLDOWN_MS;

export type NoteCodeOptions = EmailedCodeOptions;

/** One code per account and guestbook, tied to the session and couple email it was asked for with. */
const subject = ({ userId, eventId, sessionToken, coupleEmail }: UnlockBinding): CodeSubject => ({
  key: `${userId}:${eventId}`,
  boundTo: [sessionToken, coupleEmail],
});

/** The code emailed to the couple to open their secret notes. The caller checks that the account is the couple. */
export class NoteCodes {
  private readonly codes: EmailedCodes;

  constructor(options: NoteCodeOptions = {}) {
    this.codes = new EmailedCodes("Guestbook.NoteCodes", options);
  }

  send(binding: UnlockBinding, title: string): Promise<{ resendInSeconds: number }> {
    return this.codes.send(subject(binding), binding.externalId, (code) =>
      MailerUtilities.sendMail(notesCodeMail(binding.coupleEmail, title, code, NOTES_CODE_TTL_MINUTES)),
    );
  }

  use(binding: UnlockBinding, code: string): void {
    this.codes.use(subject(binding), code);
  }
}
