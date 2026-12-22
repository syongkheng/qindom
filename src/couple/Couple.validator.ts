import { Exceptions } from "../exceptions/AppExceptions.js";
import { StructuralValidationUtilities as V, charLength } from "../utils/StructuralValidationUtilities.js";
import {
  AngbaoMethod,
  CoupleAdminInterestNotifiedBody,
  CoupleAdminOrderCreateBody,
  CoupleAngbaoBody,
  CoupleAngbaoCountedBody,
  CoupleCheckInBody,
  CoupleGuestBody,
  CoupleGuestBulkDeleteBody,
  CoupleGuestImportBody,
  CoupleGuestUpdateBody,
  CoupleInterestBody,
  CoupleOrderBody,
  CoupleOrderStatusBody,
  CoupleRsvpBody,
  CouplePartnerTitle,
  CoupleRsvpSettingsDto,
  CoupleSeatingSettingsDto,
  CoupleSeatingUpdateBody,
  CoupleSiteContentDto,
  CoupleStationBody,
  CoupleTableDto,
  CoupleWeddingCreateBody,
  CoupleWeddingDeleteBody,
  CoupleWeddingUpdateBody,
  DietaryTag,
  GuestSide,
  GuestStatus,
  OrderStatus,
  ProductKey,
  StationWalkInBody,
  TableShape,
} from "./Couple.types.js";
import {
  ANALYTICS_DEFAULT_DAYS,
  ANALYTICS_MAX_DAYS,
  BANQUET_NOTES_MAX_LENGTH,
  CUSTOM_ANSWER_MAX_LENGTH,
  CUSTOM_QUESTION_MAX_LENGTH,
  DIETARY_NOTES_MAX_LENGTH,
  DIETARY_TAGS,
  EMAIL_MAX_LENGTH,
  GROUP_NAME_MAX_LENGTH,
  GUEST_MESSAGE_MAX_LENGTH,
  GUEST_NAME_MAX_LENGTH,
  MAX_ANGBAO_CENTS,
  MAX_BABY_CHAIRS,
  MAX_CANVAS_X,
  MAX_CANVAS_Y,
  MAX_FAQ_ITEMS,
  MAX_GUESTS_PER_BULK_DELETE,
  MAX_GUESTS_PER_IMPORT,
  MAX_GUESTS_PER_WEDDING,
  MAX_INVITED_SEATS,
  MAX_PARTY_NAMES,
  MAX_PARTY_SIZE_SETTING,
  MAX_SCHEDULE_ITEMS,
  MAX_SITE_CONTENT_BYTES,
  MAX_SORT_ORDER,
  MAX_TABLE_CAPACITY,
  MAX_TABLES_PER_WEDDING,
  MIN_SEATS,
  MIN_TABLE_CAPACITY,
  ORDER_DOMAIN_MAX_LENGTH,
  ORDER_NOTE_MAX_LENGTH,
  PARTNER_NAME_MAX_LENGTH,
  PARTNER_NAME_ZH_MAX_LENGTH,
  PARTY_NAME_MAX_LENGTH,
  RESERVED_SLUGS,
  SLUG_MAX_LENGTH,
  SLUG_MIN_LENGTH,
  SOURCE_TAG_MAX_LENGTH,
  STATION_NAME_MAX_LENGTH,
  TABLE_LABEL_MAX_LENGTH,
  TABLE_NAME_MAX_LENGTH,
  THEME_ACCENT_MAX_LENGTH,
  VENUE_ADDRESS_MAX_LENGTH,
  VENUE_MAP_URL_MAX_LENGTH,
  VENUE_NAME_MAX_LENGTH,
} from "./Couple.constants.js";

// Request-body validators of the couple module. Contract: wedding-welfare docs/backend-contract.md §5–6.
// Round-trip rule: a field ABSENT (`undefined`) = unchanged, `null` or `""` = clear. Text caps count code
// points and match the column widths (an oversized value is a 400, never a truncation). The frontend
// `limits.ts` mirrors the caps in Couple.constants.ts: keep in sync.

type Json = Record<string, unknown>;
type Parse<T> = (value: unknown, field: string) => T;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
const DOMAIN_PATTERN = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const THEME_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
const ACCENT_PRESET_PATTERN = /^[a-z][a-z0-9-]{1,15}$/;
const ACCENT_HEX_PATTERN = /^#[0-9a-fA-F]{6}$/;
const SOURCE_TAG_PATTERN = /^[a-z0-9_]{1,32}$/;
const INVITE_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{8}$/;
const SG_LOCAL_PHONE = /^[3689]\d{7}$/;
const INTERNATIONAL_PHONE = /^\+\d{8,15}$/;
const PHONE_SEPARATORS = /[\s\-()]/g;
const SG_COUNTRY_PREFIX = "+65";
const SCHEDULE_TIME_MAX_LENGTH = 20;
const SCHEDULE_TITLE_MAX_LENGTH = 80;
const SCHEDULE_DESCRIPTION_MAX_LENGTH = 300;
const FAQ_QUESTION_MAX_LENGTH = 200;
const FAQ_ANSWER_MAX_LENGTH = 1000;
const HERO_TAGLINE_MAX_LENGTH = 120;
const STORY_MAX_LENGTH = 5000;
const VENUE_NOTES_MAX_LENGTH = 500;
const DRESS_CODE_MAX_LENGTH = 300;
const RSVP_NOTE_MAX_LENGTH = 500;
const ROTATION_RECT_ONLY = 90;
const MAX_SEATING_ASSIGNMENTS = MAX_GUESTS_PER_WEDDING;
const MAX_DATE_MS = 8.64e15;
const HONEYPOT_MAX_LENGTH = 200;

/** Defaults a missing `rsvpSettings` takes (contract §5.2). */
export const DEFAULT_RSVP_SETTINGS: CoupleRsvpSettingsDto = { askDietary: true, askSide: true, customQuestion: null };

// ── Primitives ──────────────────────────────────────────────────────────────

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The body must be a JSON object. */
function asObject(value: unknown, field = "body"): Json {
  if (!isRecord(value)) throw new Exceptions.InvalidRequest(field, "format");
  return value;
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new Exceptions.InvalidRequest(field, "format");
  if (value < min || value > max) throw new Exceptions.InvalidRequest(field, "format");
  return value;
}

function bool(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Exceptions.InvalidRequest(field, "format");
  return value;
}

/**
 * Round-trip field: `undefined` = absent (unchanged), `null` / `""` = clear (null), else parsed.
 * `undefined` is returned as is so callers can tell "absent" from "clear".
 */
function optional<T>(value: unknown, field: string, parse: Parse<T>): T | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  return parse(value, field);
}

const text =
  (max: number): Parse<string> =>
  (value, field) => {
    const parsed = V.optionalText(value, field, max);
    if (parsed === null) throw new Exceptions.InvalidRequest(field, "format");
    return parsed;
  };

/** Optional text: absent → undefined, blank / null → null. */
function optionalText(value: unknown, field: string, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  return V.optionalText(value, field, max);
}

/** Unix ms timestamp, or a clear. */
const dateMs: Parse<number> = (value, field) => integer(value, field, 0, MAX_DATE_MS);

function oneOfValues<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  V.oneOf(value, allowed, field);
  return value as T;
}

/** `/path` and `?param` come in as strings (and arrays when repeated): only a plain string is accepted. */
function queryString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// ── Params ──────────────────────────────────────────────────────────────────

/** A UUID path parameter or body id (lower-cased); bad format → 400 `invalid_request_<field>`. */
export function validateUuidParam(value: unknown, field: string): string {
  const uuid = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!UUID_PATTERN.test(uuid)) throw new Exceptions.InvalidRequest(field, "format");
  return uuid;
}

/** A public site path segment: lower-cased; a malformed value can't exist, so callers answer 404. */
export function parseSlugParam(value: unknown): string | null {
  const slug = typeof value === "string" ? value.trim().toLowerCase() : "";
  return slugProblem(slug) === null ? slug : null;
}

/** An invite / pass code from a path, upper-cased; malformed → null (callers answer 404). */
export function parseInviteCodeParam(value: unknown): string | null {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  return INVITE_CODE_PATTERN.test(code) ? code : null;
}

/** Why a slug can't be used (`format` or `reserved`), or null when it is well-formed and allowed. */
export function slugProblem(slug: string): "format" | "reserved" | null {
  const isWellFormed =
    charLength(slug) >= SLUG_MIN_LENGTH &&
    charLength(slug) <= SLUG_MAX_LENGTH &&
    SLUG_PATTERN.test(slug) &&
    !slug.includes("--");
  if (!isWellFormed) return "format";
  return RESERVED_SLUGS.has(slug) ? "reserved" : null;
}

/** Trim + lower-case. Anything not well-formed or reserved → 400 `invalid_request_<field>` (format). */
export function validateSlug(value: unknown, field = "slug"): string {
  V.requiredString(value, field);
  const slug = (value as string).trim().toLowerCase();
  if (slugProblem(slug) !== null) throw new Exceptions.InvalidRequest(field, "format");
  return slug;
}

/** Lenient `?days=`: missing or invalid → 30, clamped to 1–90. */
export function parseAnalyticsDays(value: unknown): number {
  const raw = queryString(value);
  const days = raw !== undefined && /^\d{1,6}$/.test(raw) ? Number(raw) : ANALYTICS_DEFAULT_DAYS;
  return Math.min(Math.max(days, 1), ANALYTICS_MAX_DAYS);
}

export function validateSlugQuery(value: unknown): string {
  const raw = queryString(value);
  if (raw === undefined) throw new Exceptions.InvalidRequest("slug", "mandatory");
  return raw.trim().toLowerCase();
}

/** Lower-cased hostname for `/sites/by-domain/:host`; malformed → null (404). */
export function parseDomainParam(value: unknown): string | null {
  const host = typeof value === "string" ? value.trim().toLowerCase() : "";
  return DOMAIN_PATTERN.test(host) ? host : null;
}

// ── Phone, email ────────────────────────────────────────────────────────────

/**
 * Stored form of a phone number: separators stripped; an 8-digit Singapore number starting 3/6/8/9 →
 * `+65XXXXXXXX`; otherwise `+` and 8–15 digits. Anything else → 400 `invalid_request_<field>`.
 */
export function normalisePhone(value: unknown, field = "phone"): string {
  V.requiredString(value, field);
  const stripped = (value as string).replace(PHONE_SEPARATORS, "");
  if (SG_LOCAL_PHONE.test(stripped)) return `${SG_COUNTRY_PREFIX}${stripped}`;
  if (INTERNATIONAL_PHONE.test(stripped)) return stripped;
  throw new Exceptions.InvalidRequest(field, "format");
}

const emailText: Parse<string> = (value, field) => {
  const email = text(EMAIL_MAX_LENGTH)(value, field).toLowerCase();
  V.email(email, field);
  return email;
};

// ── Weddings ────────────────────────────────────────────────────────────────

function parseRsvpSettings(value: unknown, field: string): CoupleRsvpSettingsDto {
  const o = asObject(value, field);
  return {
    askDietary: bool(o.askDietary, `${field}.askDietary`),
    askSide: bool(o.askSide, `${field}.askSide`),
    customQuestion: V.optionalText(o.customQuestion, `${field}.customQuestion`, CUSTOM_QUESTION_MAX_LENGTH),
  };
}

function arrayOf<T>(value: unknown, field: string, max: number, parse: (item: unknown, itemField: string) => T): T[] {
  if (!Array.isArray(value)) throw new Exceptions.InvalidRequest(field, "format");
  if (value.length > max) throw new Exceptions.InvalidRequest(field, "limit");
  return value.map((item, i) => parse(item, `${field}[${i}]`));
}

function partnerTitle(value: unknown, field: string): CouplePartnerTitle | null {
  if (value === undefined || value === null || value === "") return null;
  if (value !== "Mr" && value !== "Ms") throw new Exceptions.InvalidRequest(field, "format");
  return value;
}

function parseSiteContent(value: unknown, field: string): CoupleSiteContentDto {
  const o = asObject(value, field);
  const content: CoupleSiteContentDto = {
    heroTagline: V.optionalText(o.heroTagline, `${field}.heroTagline`, HERO_TAGLINE_MAX_LENGTH),
    story: V.optionalText(o.story, `${field}.story`, STORY_MAX_LENGTH),
    schedule: arrayOf(o.schedule ?? [], `${field}.schedule`, MAX_SCHEDULE_ITEMS, (item, itemField) => {
      const s = asObject(item, itemField);
      return {
        time: V.requiredText(s.time, `${itemField}.time`, SCHEDULE_TIME_MAX_LENGTH),
        title: V.requiredText(s.title, `${itemField}.title`, SCHEDULE_TITLE_MAX_LENGTH),
        description: V.optionalText(s.description, `${itemField}.description`, SCHEDULE_DESCRIPTION_MAX_LENGTH),
      };
    }),
    venueNotes: V.optionalText(o.venueNotes, `${field}.venueNotes`, VENUE_NOTES_MAX_LENGTH),
    dressCode: V.optionalText(o.dressCode, `${field}.dressCode`, DRESS_CODE_MAX_LENGTH),
    faq: arrayOf(o.faq ?? [], `${field}.faq`, MAX_FAQ_ITEMS, (item, itemField) => {
      const f = asObject(item, itemField);
      return {
        question: V.requiredText(f.question, `${itemField}.question`, FAQ_QUESTION_MAX_LENGTH),
        answer: V.requiredText(f.answer, `${itemField}.answer`, FAQ_ANSWER_MAX_LENGTH),
      };
    }),
    rsvpNote: V.optionalText(o.rsvpNote, `${field}.rsvpNote`, RSVP_NOTE_MAX_LENGTH),
    partnerOneTitle: partnerTitle(o.partnerOneTitle, `${field}.partnerOneTitle`),
    partnerTwoTitle: partnerTitle(o.partnerTwoTitle, `${field}.partnerTwoTitle`),
  };
  // tb_couple_wedding.site_content is MEDIUMTEXT; 64 KB keeps one site small.
  if (Buffer.byteLength(JSON.stringify(content), "utf8") > MAX_SITE_CONTENT_BYTES) {
    throw new Exceptions.InvalidRequest(field, "limit");
  }
  return content;
}

const httpsUrl: Parse<string> = (value, field) => {
  const url = text(VENUE_MAP_URL_MAX_LENGTH)(value, field);
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw new Exceptions.InvalidRequest(field, "format");
  }
  if (protocol !== "https:") throw new Exceptions.InvalidRequest(field, "format");
  return url;
};

const accent: Parse<string> = (value, field) => {
  const accentValue = text(THEME_ACCENT_MAX_LENGTH)(value, field);
  if (!ACCENT_PRESET_PATTERN.test(accentValue) && !ACCENT_HEX_PATTERN.test(accentValue)) {
    throw new Exceptions.InvalidRequest(field, "format");
  }
  return accentValue;
};

/** Fields shared by create and update; each is `undefined` when absent. */
function parseWeddingFields(b: Json): Omit<CoupleWeddingUpdateBody, "isPublished" | "hideFooterBadge"> {
  const fields: CoupleWeddingUpdateBody = {};
  const set = <K extends keyof CoupleWeddingUpdateBody>(key: K, value: CoupleWeddingUpdateBody[K] | undefined) => {
    if (value !== undefined) fields[key] = value;
  };
  if (b.slug !== undefined) set("slug", validateSlug(b.slug));
  if (b.partnerOneName !== undefined) {
    set("partnerOneName", V.requiredText(b.partnerOneName, "partnerOneName", PARTNER_NAME_MAX_LENGTH));
  }
  if (b.partnerTwoName !== undefined) {
    set("partnerTwoName", V.requiredText(b.partnerTwoName, "partnerTwoName", PARTNER_NAME_MAX_LENGTH));
  }
  set("partnerOneNameZh", optionalText(b.partnerOneNameZh, "partnerOneNameZh", PARTNER_NAME_ZH_MAX_LENGTH));
  set("partnerTwoNameZh", optionalText(b.partnerTwoNameZh, "partnerTwoNameZh", PARTNER_NAME_ZH_MAX_LENGTH));
  set("eventStartAt", optional(b.eventStartAt, "eventStartAt", dateMs));
  set("venueName", optionalText(b.venueName, "venueName", VENUE_NAME_MAX_LENGTH));
  set("venueAddress", optionalText(b.venueAddress, "venueAddress", VENUE_ADDRESS_MAX_LENGTH));
  set("venueMapUrl", optional(b.venueMapUrl, "venueMapUrl", httpsUrl));
  set("banquetNotes", optionalText(b.banquetNotes, "banquetNotes", BANQUET_NOTES_MAX_LENGTH));
  set("rsvpDeadlineAt", optional(b.rsvpDeadlineAt, "rsvpDeadlineAt", dateMs));
  if (b.maxPartySize !== undefined)
    set("maxPartySize", integer(b.maxPartySize, "maxPartySize", 1, MAX_PARTY_SIZE_SETTING));
  if (b.rsvpSettings !== undefined) set("rsvpSettings", parseRsvpSettings(b.rsvpSettings, "rsvpSettings"));
  if (b.theme !== undefined) {
    V.regex(b.theme, THEME_PATTERN, "theme");
    set("theme", b.theme as string);
  }
  set("themeAccent", optional(b.themeAccent, "themeAccent", accent));
  if (b.content !== undefined) set("content", parseSiteContent(b.content, "content"));
  return fields;
}

export function validateWeddingCreateBody(body: unknown): CoupleWeddingCreateBody {
  const b = asObject(body);
  V.required(b.slug, "slug");
  V.required(b.partnerOneName, "partnerOneName");
  V.required(b.partnerTwoName, "partnerTwoName");
  return parseWeddingFields(b) as CoupleWeddingCreateBody;
}

export function validateWeddingUpdateBody(body: unknown): CoupleWeddingUpdateBody {
  const b = asObject(body);
  const update: CoupleWeddingUpdateBody = parseWeddingFields(b);
  if (b.isPublished !== undefined) update.isPublished = bool(b.isPublished, "isPublished");
  if (b.hideFooterBadge !== undefined) update.hideFooterBadge = bool(b.hideFooterBadge, "hideFooterBadge");
  if (Object.keys(update).length === 0) throw new Exceptions.InvalidRequest("body", "mandatory");
  return update;
}

export function validateWeddingDeleteBody(body: unknown): CoupleWeddingDeleteBody {
  const b = asObject(body);
  return { confirmSlug: V.requiredText(b.confirmSlug, "confirmSlug", SLUG_MAX_LENGTH) };
}

// ── Guests ──────────────────────────────────────────────────────────────────

const GUEST_STATUSES = Object.values(GuestStatus);
const GUEST_SIDES = Object.values(GuestSide);

function parseDietaryTags(value: unknown, field: string): DietaryTag[] {
  const tags = arrayOf(value, field, DIETARY_TAGS.length, (item, itemField) =>
    oneOfValues(item, DIETARY_TAGS, itemField),
  );
  return [...new Set(tags)];
}

function parsePartyNames(value: unknown, field: string): string[] {
  return arrayOf(value, field, MAX_PARTY_NAMES, (item, itemField) =>
    V.requiredText(item, itemField, PARTY_NAME_MAX_LENGTH),
  );
}

const sideValue: Parse<GuestSide> = (value, field) => oneOfValues(value, GUEST_SIDES, field);

/**
 * One guest (party). `prefix` is the error-path prefix inside an import (`guests[3].`). With `partial`
 * (update) only the fields sent come back; otherwise defaults are filled (status pending, 1 seat…).
 * `attendingCount ≤ invitedSeats` is checked here when both are present and again by the service
 * after merging with the stored row.
 */
function parseGuest(body: unknown, prefix: string, partial: boolean): CoupleGuestBody {
  const b = asObject(body, prefix.replace(/\.$/, "") || "body");
  const f = (name: string) => `${prefix}${name}`;
  const guest = {} as CoupleGuestBody;

  if (!partial || b.name !== undefined) guest.name = V.requiredText(b.name, f("name"), GUEST_NAME_MAX_LENGTH);

  const assign = <K extends keyof CoupleGuestBody>(key: K, value: CoupleGuestBody[K] | undefined) => {
    if (value !== undefined) guest[key] = value;
  };
  if (b.partyNames !== undefined) assign("partyNames", parsePartyNames(b.partyNames, f("partyNames")));
  assign("email", optional(b.email, f("email"), emailText));
  if (b.phone === undefined) assign("phone", undefined);
  else assign("phone", b.phone === null || b.phone === "" ? null : normalisePhone(b.phone, f("phone")));
  assign("side", optional(b.side, f("side"), sideValue));
  assign("groupName", optionalText(b.groupName, f("groupName"), GROUP_NAME_MAX_LENGTH));
  if (b.status !== undefined) assign("status", oneOfValues(b.status, GUEST_STATUSES, f("status")));
  if (b.invitedSeats !== undefined) {
    assign("invitedSeats", integer(b.invitedSeats, f("invitedSeats"), MIN_SEATS, MAX_INVITED_SEATS));
  }
  assign(
    "attendingCount",
    optional(b.attendingCount, f("attendingCount"), (v, fld) => integer(v, fld, MIN_SEATS, MAX_INVITED_SEATS)),
  );
  if (b.babyChairs !== undefined) assign("babyChairs", integer(b.babyChairs, f("babyChairs"), 0, MAX_BABY_CHAIRS));
  if (b.dietaryTags !== undefined) assign("dietaryTags", parseDietaryTags(b.dietaryTags, f("dietaryTags")));
  assign("dietaryNotes", optionalText(b.dietaryNotes, f("dietaryNotes"), DIETARY_NOTES_MAX_LENGTH));
  if (b.isWalkIn !== undefined) assign("isWalkIn", bool(b.isWalkIn, f("isWalkIn")));

  const { attendingCount, invitedSeats } = guest;
  if (attendingCount != null && invitedSeats !== undefined && attendingCount > invitedSeats) {
    throw new Exceptions.InvalidRequest(f("attendingCount"), "format");
  }
  if (!partial) applyGuestDefaults(guest, f);
  return guest;
}

/** Create-time defaults: an attending party defaults to all its seats; other statuses carry no count. */
function applyGuestDefaults(guest: CoupleGuestBody, f: (name: string) => string): void {
  guest.status ??= GuestStatus.PENDING;
  guest.invitedSeats ??= MIN_SEATS;
  if (guest.status === GuestStatus.ATTENDING) guest.attendingCount ??= guest.invitedSeats;
  else if (guest.attendingCount != null) throw new Exceptions.InvalidRequest(f("attendingCount"), "format");
  else guest.attendingCount = null;
}

export function validateGuestBody(body: unknown): CoupleGuestBody {
  return parseGuest(body, "", false);
}

export function validateGuestUpdateBody(body: unknown): CoupleGuestUpdateBody {
  const guest = parseGuest(body, "", true);
  if ("isWalkIn" in guest) throw new Exceptions.InvalidRequest("isWalkIn", "format");
  if (Object.keys(guest).length === 0) throw new Exceptions.InvalidRequest("body", "mandatory");
  return guest;
}

/** 1–1000 guests, all-or-nothing (`invalid_request_guests[i].<field>`); a phone twice in the file fails on the later row. */
export function validateGuestImportBody(body: unknown): CoupleGuestImportBody {
  const b = asObject(body);
  V.required(b.guests, "guests");
  if (!Array.isArray(b.guests) || b.guests.length === 0) throw new Exceptions.InvalidRequest("guests", "format");
  if (b.guests.length > MAX_GUESTS_PER_IMPORT) throw new Exceptions.InvalidRequest("guests", "limit");

  const seenPhones = new Set<string>();
  const guests = b.guests.map((item, i) => {
    const guest = parseGuest(item, `guests[${i}].`, false);
    if (guest.isWalkIn) throw new Exceptions.InvalidRequest(`guests[${i}].isWalkIn`, "format");
    if (guest.phone) {
      if (seenPhones.has(guest.phone)) throw new Exceptions.InvalidRequest(`guests[${i}].phone`, "format");
      seenPhones.add(guest.phone);
    }
    return guest;
  });
  return { guests };
}

export function validateGuestBulkDeleteBody(body: unknown): CoupleGuestBulkDeleteBody {
  const b = asObject(body);
  V.required(b.guestIds, "guestIds");
  if (!Array.isArray(b.guestIds) || b.guestIds.length === 0) throw new Exceptions.InvalidRequest("guestIds", "format");
  if (b.guestIds.length > MAX_GUESTS_PER_BULK_DELETE) throw new Exceptions.InvalidRequest("guestIds", "limit");
  const ids = b.guestIds.map((id, i) => validateUuidParam(id, `guestIds[${i}]`));
  return { guestIds: [...new Set(ids)] };
}

// ── Seating ─────────────────────────────────────────────────────────────────

function parseSeatingSettings(value: unknown, field: string): CoupleSeatingSettingsDto {
  const o = asObject(value, field);
  const defaults = asObject(o.defaults, `${field}.defaults`);
  const stageValue = o.stage === undefined || o.stage === null ? null : asObject(o.stage, `${field}.stage`);
  return {
    defaults: {
      capacity: integer(defaults.capacity, `${field}.defaults.capacity`, MIN_TABLE_CAPACITY, MAX_TABLE_CAPACITY),
      skipNumbers: bool(defaults.skipNumbers, `${field}.defaults.skipNumbers`),
    },
    babyChairTakesSeat: bool(o.babyChairTakesSeat, `${field}.babyChairTakesSeat`),
    stage: stageValue && {
      x: integer(stageValue.x, `${field}.stage.x`, 0, MAX_CANVAS_X),
      y: integer(stageValue.y, `${field}.stage.y`, 0, MAX_CANVAS_Y),
      w: integer(stageValue.w, `${field}.stage.w`, 0, MAX_CANVAS_X),
      h: integer(stageValue.h, `${field}.stage.h`, 0, MAX_CANVAS_Y),
    },
  };
}

function parseTable(item: unknown, field: string): CoupleTableDto {
  const t = asObject(item, field);
  const shape = oneOfValues(t.shape, Object.values(TableShape), `${field}.shape`);
  const rotation = t.rotation === undefined ? 0 : integer(t.rotation, `${field}.rotation`, 0, ROTATION_RECT_ONLY);
  if (rotation !== 0 && rotation !== ROTATION_RECT_ONLY)
    throw new Exceptions.InvalidRequest(`${field}.rotation`, "format");
  return {
    id: validateUuidParam(t.id, `${field}.id`),
    label: V.requiredText(t.label, `${field}.label`, TABLE_LABEL_MAX_LENGTH),
    name: V.optionalText(t.name, `${field}.name`, TABLE_NAME_MAX_LENGTH),
    shape,
    capacity: integer(t.capacity, `${field}.capacity`, MIN_TABLE_CAPACITY, MAX_TABLE_CAPACITY),
    x: integer(t.x, `${field}.x`, 0, MAX_CANVAS_X),
    y: integer(t.y, `${field}.y`, 0, MAX_CANVAS_Y),
    // Only rect tables rotate; a round table's rotation is meaningless, so it is stored as 0.
    rotation: shape === TableShape.RECT ? rotation : 0,
    sortOrder: integer(t.sortOrder ?? 0, `${field}.sortOrder`, 0, MAX_SORT_ORDER),
  };
}

/** Whole-plan save (§5.4): complete table list (≤150, unique ids); every assignment points at a listed table or null. */
export function validateSeatingUpdateBody(body: unknown): CoupleSeatingUpdateBody {
  const b = asObject(body);
  V.required(b.version, "version");
  const version = integer(b.version, "version", 0, 0xffffffff);
  const settings = parseSeatingSettings(b.settings, "settings");
  V.required(b.tables, "tables");
  const tables = arrayOf(b.tables, "tables", MAX_TABLES_PER_WEDDING, parseTable);
  const tableIds = new Set<string>();
  tables.forEach((table, i) => {
    if (tableIds.has(table.id)) throw new Exceptions.InvalidRequest(`tables[${i}].id`, "format");
    tableIds.add(table.id);
  });

  const rawAssignments = asObject(b.assignments ?? {}, "assignments");
  const entries = Object.entries(rawAssignments);
  if (entries.length > MAX_SEATING_ASSIGNMENTS) throw new Exceptions.InvalidRequest("assignments", "limit");
  const assignments: Record<string, string | null> = {};
  for (const [guestId, tableId] of entries) {
    const key = validateUuidParam(guestId, `assignments.${guestId}`);
    if (tableId === null) {
      assignments[key] = null;
      continue;
    }
    const table = validateUuidParam(tableId, `assignments.${guestId}`);
    if (!tableIds.has(table)) throw new Exceptions.InvalidRequest(`assignments.${guestId}`, "format");
    assignments[key] = table;
  }
  return { version, settings, tables, assignments };
}

// ── Public RSVP ─────────────────────────────────────────────────────────────

/**
 * Public RSVP. `phone` is REQUIRED for an open RSVP (no `inviteCode`): it is the identity key.
 * The honeypot `website` is returned as sent (capped), the service decides what to do with it.
 */
export function validateRsvpBody(body: unknown): CoupleRsvpBody {
  const b = asObject(body);
  const inviteCode = optional(b.inviteCode, "inviteCode", (value, field) => {
    const code = typeof value === "string" ? value.trim().toUpperCase() : "";
    if (!INVITE_CODE_PATTERN.test(code)) throw new Exceptions.InvalidRequest(field, "format");
    return code;
  });
  const rsvp: CoupleRsvpBody = {
    inviteCode: inviteCode ?? null,
    name: V.requiredText(b.name, "name", GUEST_NAME_MAX_LENGTH),
    attending: bool(b.attending, "attending"),
  };
  const phone = optional(b.phone, "phone", (value, field) => normalisePhone(value, field));
  if (phone === undefined && !rsvp.inviteCode) throw new Exceptions.InvalidRequest("phone", "mandatory");
  if (phone === null && !rsvp.inviteCode) throw new Exceptions.InvalidRequest("phone", "mandatory");
  rsvp.phone = phone ?? null;
  rsvp.email = optional(b.email, "email", emailText) ?? null;
  if (rsvp.attending) {
    V.required(b.attendingCount, "attendingCount");
    rsvp.attendingCount = integer(b.attendingCount, "attendingCount", MIN_SEATS, MAX_INVITED_SEATS);
  }
  rsvp.babyChairs = b.babyChairs === undefined ? 0 : integer(b.babyChairs, "babyChairs", 0, MAX_BABY_CHAIRS);
  rsvp.partyNames = b.partyNames === undefined ? [] : parsePartyNames(b.partyNames, "partyNames");
  rsvp.dietaryTags = b.dietaryTags === undefined ? [] : parseDietaryTags(b.dietaryTags, "dietaryTags");
  rsvp.dietaryNotes = V.optionalText(b.dietaryNotes, "dietaryNotes", DIETARY_NOTES_MAX_LENGTH);
  rsvp.side = optional(b.side, "side", sideValue) ?? null;
  rsvp.customAnswer = V.optionalText(b.customAnswer, "customAnswer", CUSTOM_ANSWER_MAX_LENGTH);
  rsvp.message = V.optionalText(b.message, "message", GUEST_MESSAGE_MAX_LENGTH);
  if (b.website !== undefined) {
    V.string(b.website, "website");
    if (charLength(b.website as string) > HONEYPOT_MAX_LENGTH) throw new Exceptions.InvalidRequest("website", "format");
    rsvp.website = b.website as string;
  }
  return rsvp;
}

// ── Stations, check-in, angbao ──────────────────────────────────────────────

export function validateStationBody(body: unknown): CoupleStationBody {
  const b = asObject(body);
  const station: CoupleStationBody = { name: V.requiredText(b.name, "name", STATION_NAME_MAX_LENGTH) };
  if (b.canRecordAngbao !== undefined) station.canRecordAngbao = bool(b.canRecordAngbao, "canRecordAngbao");
  return station;
}

export function validateStationUpdateBody(body: unknown): Partial<CoupleStationBody> {
  const b = asObject(body);
  const update: Partial<CoupleStationBody> = {};
  if (b.name !== undefined) update.name = V.requiredText(b.name, "name", STATION_NAME_MAX_LENGTH);
  if (b.canRecordAngbao !== undefined) update.canRecordAngbao = bool(b.canRecordAngbao, "canRecordAngbao");
  if (Object.keys(update).length === 0) throw new Exceptions.InvalidRequest("body", "mandatory");
  return update;
}

export function validateCheckInBody(body: unknown): CoupleCheckInBody {
  const b = asObject(body);
  V.required(b.checkedIn, "checkedIn");
  const checkIn: CoupleCheckInBody = { checkedIn: bool(b.checkedIn, "checkedIn") };
  if (b.count !== undefined && b.count !== null)
    checkIn.count = integer(b.count, "count", MIN_SEATS, MAX_INVITED_SEATS);
  return checkIn;
}

const cents: Parse<number> = (value, field) => integer(value, field, 0, MAX_ANGBAO_CENTS);

/** `amountCents: null` clears the record. */
export function validateAngbaoBody(body: unknown): CoupleAngbaoBody {
  const b = asObject(body);
  if (b.amountCents === undefined) throw new Exceptions.InvalidRequest("amountCents", "mandatory");
  const amountCents = b.amountCents === null ? null : cents(b.amountCents, "amountCents");
  const method = optional(b.method, "method", (value, field) => oneOfValues(value, Object.values(AngbaoMethod), field));
  return { amountCents, method: method ?? null };
}

/** Usher variant: an amount is required (an usher can't clear a record). */
export function validateStationAngbaoBody(body: unknown): CoupleAngbaoBody & { amountCents: number } {
  const angbao = validateAngbaoBody(body);
  if (angbao.amountCents === null) throw new Exceptions.InvalidRequest("amountCents", "mandatory");
  return { amountCents: angbao.amountCents, method: angbao.method };
}

export function validateAngbaoCountedBody(body: unknown): CoupleAngbaoCountedBody {
  const b = asObject(body);
  const counted: CoupleAngbaoCountedBody = {};
  for (const key of ["bride", "groom", "both"] as const) {
    const value = optional(b[key], key, cents);
    if (value !== undefined) counted[key] = value;
  }
  if (Object.keys(counted).length === 0) throw new Exceptions.InvalidRequest("body", "mandatory");
  return counted;
}

export function validateWalkInBody(body: unknown): StationWalkInBody {
  const b = asObject(body);
  V.required(b.count, "count");
  return {
    name: V.requiredText(b.name, "name", GUEST_NAME_MAX_LENGTH),
    count: integer(b.count, "count", MIN_SEATS, MAX_INVITED_SEATS),
    side: optional(b.side, "side", sideValue) ?? null,
  };
}

// ── Orders and interest ─────────────────────────────────────────────────────

const PRODUCTS = Object.values(ProductKey);
const WRITABLE_ORDER_STATUSES = [OrderStatus.PAID, OrderStatus.ACTIVE, OrderStatus.CANCELLED] as const;

/** Lower-cased custom domain; not awense.com or a subdomain of it. */
export function validateDomain(value: unknown, field = "domain"): string {
  const domain = text(ORDER_DOMAIN_MAX_LENGTH)(value, field).toLowerCase();
  const isOwnDomain = domain === "awense.com" || domain.endsWith(".awense.com");
  if (!DOMAIN_PATTERN.test(domain) || isOwnDomain) throw new Exceptions.InvalidRequest(field, "format");
  return domain;
}

export function validateProduct(value: unknown, field = "product"): ProductKey {
  V.required(value, field);
  return oneOfValues(value, PRODUCTS, field);
}

function orderFields(b: Json, product: ProductKey) {
  const note = V.optionalText(b.note, "note", ORDER_NOTE_MAX_LENGTH);
  if (product === ProductKey.CUSTOM_DOMAIN) {
    V.required(b.domain, "domain");
    return { domain: validateDomain(b.domain), note };
  }
  if (b.domain !== undefined && b.domain !== null && b.domain !== "")
    throw new Exceptions.InvalidRequest("domain", "format");
  return { domain: null, note };
}

export function validateOrderBody(body: unknown): CoupleOrderBody {
  const b = asObject(body);
  const product = validateProduct(b.product);
  return { product, ...orderFields(b, product) };
}

export function validateAdminOrderCreateBody(body: unknown): CoupleAdminOrderCreateBody {
  const b = asObject(body);
  const product = validateProduct(b.product);
  return { weddingSlug: validateSlug(b.weddingSlug, "weddingSlug"), product, ...orderFields(b, product) };
}

export function validateOrderStatusBody(body: unknown): CoupleOrderStatusBody {
  const b = asObject(body);
  V.required(b.status, "status");
  const status = oneOfValues(b.status, WRITABLE_ORDER_STATUSES, "status");
  const expiresAt = optional(b.expiresAt, "expiresAt", dateMs);
  return expiresAt === undefined ? { status } : { status, expiresAt };
}

/** `?status=` filter of the admin order list; absent → all. */
export function parseOrderStatusFilter(value: unknown): OrderStatus | undefined {
  const raw = queryString(value);
  if (raw === undefined || raw === "") return undefined;
  return oneOfValues(raw, Object.values(OrderStatus), "status");
}

export function parseProductFilter(value: unknown): ProductKey | undefined {
  const raw = queryString(value);
  if (raw === undefined || raw === "") return undefined;
  return validateProduct(raw);
}

export function validateInterestNotifiedBody(body: unknown): CoupleAdminInterestNotifiedBody {
  return { product: validateProduct(asObject(body).product) };
}

export function validateInterestBody(body: unknown): CoupleInterestBody {
  const b = asObject(body);
  V.required(b.email, "email");
  const interest: CoupleInterestBody = {
    email: emailText(b.email, "email"),
    product: validateProduct(b.product),
    source: optional(b.source, "source", (value, field) => {
      V.regex(value, SOURCE_TAG_PATTERN, field);
      return value as string;
    }),
    weddingId: null,
  };
  if (charLength(interest.source ?? "") > SOURCE_TAG_MAX_LENGTH)
    throw new Exceptions.InvalidRequest("source", "format");
  if (b.weddingId !== undefined && b.weddingId !== null && b.weddingId !== "") {
    // An unknown id is ignored later; a malformed one is just dropped here, so a typo can't block the sign-up.
    const id = typeof b.weddingId === "string" ? b.weddingId.trim().toLowerCase() : "";
    interest.weddingId = UUID_PATTERN.test(id) ? id : null;
  }
  if (b.website !== undefined) {
    V.string(b.website, "website");
    if (charLength(b.website as string) > HONEYPOT_MAX_LENGTH) throw new Exceptions.InvalidRequest("website", "format");
    interest.website = b.website as string;
  }
  return interest;
}
