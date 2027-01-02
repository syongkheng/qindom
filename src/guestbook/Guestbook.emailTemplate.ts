import { MailOptions, MailerUtilities } from "../utils/MailerUtilities.js";
import { APP_TIMEZONE } from "../constants/Locale.js";

const esc = MailerUtilities.escapeHtml;

const SUBJECT = "Your code for the secret notes";
const FROM_NAME = "Awense Wedding";
export const PRIVACY_URL = "https://wedding.awense.com/privacy";

/** The code that opens a guestbook's secret notes, sent to the couple's email. */
export function notesCodeMail(to: string, title: string, code: string, ttlMinutes: number): MailOptions {
  return {
    to,
    fromName: FROM_NAME,
    subject: SUBJECT,
    html: `
      <p>Your code to open the secret notes of the guestbook <strong>${esc(title)}</strong> is:</p>
      <h2 style="letter-spacing:0.2em;">${esc(code)}</h2>
      <p>It opens the notes your guests wrote for you, on the account that asked for it.</p>
      <p>This code expires in <strong>${ttlMinutes} minutes</strong>. Do not share it with anyone.</p>
      <p>If you did not ask for it, change your password now.</p>
      <p><a href="${PRIVACY_URL}">Privacy policy</a></p>
    `,
  };
}

const RECOVERY_CODE_SUBJECT = "Your code for the secret note recovery tool";
const RECOVERY_NOTICE_SUBJECT = "Your secret notes were opened for recovery";

/** What the operator's recovery tool is about to do, as its code email says it. */
export interface RecoveryCodeDetails {
  action: string;
  eventId: number;
  title: string;
  reason: string;
}

/** The code that lets an admin go on in the recovery tool, sent to that admin only. */
export function recoveryCodeMail(
  to: string,
  { action, eventId, title, reason }: RecoveryCodeDetails,
  code: string,
  ttlMinutes: number,
): MailOptions {
  return {
    to,
    fromName: FROM_NAME,
    subject: RECOVERY_CODE_SUBJECT,
    html: `
      <p>Your code to <strong>${esc(action)}</strong>, guestbook ${eventId} (<strong>${esc(title)}</strong>), is:</p>
      <h2 style="letter-spacing:0.2em;">${esc(code)}</h2>
      <p>Reason given: ${esc(reason)}</p>
      <p>This code expires in <strong>${ttlMinutes} minutes</strong>. Do not share it with anyone.</p>
      <p>If you are not running the tool right now, someone else is using your account on the server: check the
      server's access and the recovery audit at once.</p>
    `,
  };
}

/**
 * Tells the couple that the operator opened their secret notes to recover them. Sent before the file is
 * written, so it promises nothing about the file. No note's words, ever.
 */
export function recoveryNoticeMail(to: string, title: string, at: number, reference: string): MailOptions {
  const when = new Date(at).toLocaleString("en-GB", {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: APP_TIMEZONE,
  });
  return {
    to,
    fromName: FROM_NAME,
    subject: RECOVERY_NOTICE_SUBJECT,
    html: `
      <p>The operator of Awense Wedding opened the secret notes of your guestbook <strong>${esc(title)}</strong>
      on <strong>${esc(when)}</strong> (Singapore time) to recover them for you, with the proof of your consent that
      they hold.</p>
      <p>The recovery is recorded under the reference ${esc(reference)}.</p>
      <p>If you did not agree to this, do not receive your notes, or have a question, contact us through the form at
      <a href="${PRIVACY_URL}">${PRIVACY_URL}</a> and quote that reference.</p>
    `,
  };
}
