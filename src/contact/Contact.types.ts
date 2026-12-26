/** Validated `POST /contact/message` body. */
export interface ContactMessageBody {
  /** Where the visitor wants the reply. Required: it is the only way back to them. */
  email: string;
  message: string;
  /** Honeypot: hidden on the site, so anything typed here means a bot. */
  website: string;
  /** Privacy policy version the visitor agreed to; passed on with the message, as nothing is stored. */
  consentVersion: string;
}

/** Same answer for real and honeypot submissions, so bots can't tell them apart. */
export interface ContactReceivedDto {
  message: "Received";
}
