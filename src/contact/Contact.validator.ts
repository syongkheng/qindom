import { StructuralValidationUtilities as V, charLength } from "../utils/StructuralValidationUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { requireConsent } from "../utils/ConsentUtilities.js";
import { ContactMessageBody } from "./Contact.types.js";

// RFC 5321 address limit. Keep in sync with fndom src/constants/ContactLimits.ts.
export const CONTACT_EMAIL_MAX_LENGTH = 254;
// Well under Telegram's 4096-character message limit (counted after HTML entities are parsed).
export const CONTACT_MESSAGE_MAX_LENGTH = 2000;
const HONEYPOT_MAX_LENGTH = 200;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Contact form: email (reply address), message and consent are required. Nothing is stored. */
export function validateContactBody(body: Record<string, unknown>): ContactMessageBody {
  const email = V.requiredText(body.email, "email", CONTACT_EMAIL_MAX_LENGTH);
  const message = V.requiredText(body.message, "message", CONTACT_MESSAGE_MAX_LENGTH);
  if (!EMAIL_REGEX.test(email)) throw new Exceptions.InvalidRequest("email", "format");

  // Not trimmed: isSpam() trims when checking.
  let website = "";
  if (body.website !== undefined && body.website !== null) {
    V.string(body.website, "website");
    website = body.website as string;
    if (charLength(website) > HONEYPOT_MAX_LENGTH) throw new Exceptions.InvalidRequest("website", "format");
  }

  return { email, message, website, consentVersion: requireConsent(body.consentVersion) };
}
