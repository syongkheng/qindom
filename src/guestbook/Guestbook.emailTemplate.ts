import { MailOptions, MailerUtilities } from "../utils/MailerUtilities.js";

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
