import { Exceptions } from "../exceptions/AppExceptions.js";
import { LogEmoji } from "../constants/LogEmoji.js";
import { StructuralValidationUtilities as V } from "../utils/StructuralValidationUtilities.js";
import {
  WeddingRsvpBody,
  WeddingRsvpGuestBody,
  WeddingRsvpPreflightBody,
  WeddingRsvpStatusQuery,
  WeddingVisitBody,
} from "./Wedding.types.js";
import { trace } from "../utils/logging/Trace.js";

// Each guest email gets its own confirmation, so the cap also bounds how many
// emails one submission can send (submitter + guests).
export const MAX_ADDITIONAL_GUESTS = 10;

// tb_wedding_rsvp / tb_wedding_rsvp_guest column widths, so an oversized value is a 400, not a DB error.
const NAME_MAX_LENGTH = 255; // name VARCHAR(255)
const EMAIL_MAX_LENGTH = 255; // email VARCHAR(255)
const CONTACT_NUMBER_MAX_LENGTH = 30; // contact_number VARCHAR(30) (CONTACT_NUMBER_REGEX caps it at 20 anyway)
const DIETARY_MAX_LENGTH = 100; // dietary_restrictions VARCHAR(100)
const MEAL_MAX_LENGTH = 100; // meal_preference VARCHAR(100)
const MESSAGE_MAX_LENGTH = 1000; // message VARCHAR(1000)

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTACT_NUMBER_REGEX = /^\+?[\d\s\-().]{7,20}$/;
const PIN_REGEX = /^\d{4}$/;

// POST /visit is a beacon: values are clipped to these lengths, never rejected.
const VISIT_LANGUAGE_MAX_LENGTH = 20;
const VISIT_TIMEZONE_MAX_LENGTH = 60;
const VISIT_SCREEN_MAX_LENGTH = 20;
const VISIT_REFERRER_MAX_LENGTH = 200;
const VISIT_PATH_MAX_LENGTH = 100;

const GUESTS_FIELD = "additionalGuestContact";

type Body = Record<string, unknown> | undefined;

function requiredEmail(value: unknown, field: string): string {
  const email = V.requiredText(value, field, EMAIL_MAX_LENGTH);
  V.email(email, field);
  return email;
}

function optionalEmail(value: unknown, field: string): string | null {
  const email = V.optionalText(value, field, EMAIL_MAX_LENGTH);
  if (email !== null) V.email(email, field, "(O)");
  return email;
}

function optionalContactNumber(value: unknown, field: string): string | null {
  const contact = V.optionalText(value, field, CONTACT_NUMBER_MAX_LENGTH);
  if (contact !== null) V.regex(contact, CONTACT_NUMBER_REGEX, field, "(O)");
  return contact;
}

function validateGuest(contact: unknown, index: number): WeddingRsvpGuestBody {
  const prefix = `${GUESTS_FIELD}[${index}]`;
  if (typeof contact !== "object" || contact === null || Array.isArray(contact)) {
    trace.line(`${prefix} object ${LogEmoji.error}`);
    throw new Exceptions.InvalidRequest(prefix, "format");
  }
  const guest = contact as Record<string, unknown>;
  return {
    name: V.requiredText(guest.name, `${prefix}.name`, NAME_MAX_LENGTH),
    email: optionalEmail(guest.email, `${prefix}.email`),
    contactNumber: optionalContactNumber(guest.contactNumber, `${prefix}.contactNumber`),
    dietaryRestrictions: V.optionalText(guest.dietaryRestrictions, `${prefix}.dietaryRestrictions`, DIETARY_MAX_LENGTH),
    mealPreference: V.optionalText(guest.mealPreference, `${prefix}.mealPreference`, MEAL_MAX_LENGTH),
  };
}

function validateGuests(value: unknown): WeddingRsvpGuestBody[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_ADDITIONAL_GUESTS) {
    trace.line(`${GUESTS_FIELD} array of ≤${MAX_ADDITIONAL_GUESTS} ${LogEmoji.error}`);
    throw new Exceptions.InvalidRequest(GUESTS_FIELD, "format");
  }
  return value.map((contact, index) => validateGuest(contact, index));
}

/** POST /rsvp: name + email + attending required; strings trimmed and capped at their column width. */
export function validateRsvpBody(body: Body): WeddingRsvpBody {
  const b = body ?? {};
  const name = V.requiredText(b.name, "name", NAME_MAX_LENGTH);
  const email = requiredEmail(b.email, "email");
  V.requiredBoolean(b.attending, "attending");
  return {
    name,
    email,
    contactNumber: optionalContactNumber(b.contactNumber, "contactNumber"),
    attending: b.attending as boolean,
    dietaryRestrictions: V.optionalText(b.dietaryRestrictions, "dietaryRestrictions", DIETARY_MAX_LENGTH),
    mealPreference: V.optionalText(b.mealPreference, "mealPreference", MEAL_MAX_LENGTH),
    message: V.optionalText(b.message, "message", MESSAGE_MAX_LENGTH),
    additionalGuestContact: validateGuests(b.additionalGuestContact),
  };
}

/** POST /rsvp/preflight: `{ email }` only. */
export function validatePreflightBody(body: Body): WeddingRsvpPreflightBody {
  return { email: requiredEmail(body?.email, "email") };
}

/** GET /rsvp/status: BOTH the name and the 4-digit pin are required, so a pin alone reveals nothing. */
export function validateStatusQuery(query: Body): WeddingRsvpStatusQuery {
  const name = V.requiredText(query?.name, "name", NAME_MAX_LENGTH);
  V.regex(query?.pin, PIN_REGEX, "pin");
  return { name, pin: query?.pin as string };
}

const clip = (value: unknown, max: number): string => (typeof value === "string" ? value.trim().slice(0, max) : "");

/** POST /visit: every field optional and clipped; anything that isn't a string becomes "". */
export function sanitiseVisitBody(body: Body): WeddingVisitBody {
  return {
    language: clip(body?.language, VISIT_LANGUAGE_MAX_LENGTH),
    timezone: clip(body?.timezone, VISIT_TIMEZONE_MAX_LENGTH),
    screen: clip(body?.screen, VISIT_SCREEN_MAX_LENGTH),
    referrer: clip(body?.referrer, VISIT_REFERRER_MAX_LENGTH),
    path: clip(body?.path, VISIT_PATH_MAX_LENGTH),
  };
}
