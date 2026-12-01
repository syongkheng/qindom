import { Exceptions } from "../exceptions/AppExceptions.js";
import { StructuralValidationUtilities as V, charLength } from "../utils/StructuralValidationUtilities.js";
import {
  AgendaFileBody,
  AgendaItemBody,
  AgendaListType,
  BookingBody,
  CoordinatesDto,
  ItineraryChallengeBody,
  ItineraryCreateBody,
  ItineraryFieldsBody,
  ItineraryUpdateBody,
  NoteItemBody,
  PackingItemBody,
} from "./Itinerary.types.js";
import { trace } from "../utils/logging/Trace.js";

type Body = Record<string, unknown>;

// ── Column widths ──
// fndom caps its planner inputs at the same widths (fndom src/constants/TravelLimits.ts): keep in sync.
// tb_travel_itinerary
const IDEMPOTENCY_KEY_MAX_LENGTH = 64; // idempotency_key VARCHAR(64)
const SESSION_TITLE_MAX_LENGTH = 512; // session_title VARCHAR(512)
const DESTINATION_MAX_LENGTH = 512; // destination VARCHAR(512)
const COUNTRY_MAX_LENGTH = 256; // country VARCHAR(256)
const SHORT_CODE_MAX_LENGTH = 16; // short_code VARCHAR(16)
const CHALLENGE_MAX_LENGTH = 6; // challenge VARCHAR(6)
// tb_travel_agenda_item
const AGENDA_CATEGORY_MAX_LENGTH = 32; // category VARCHAR(32)
const AGENDA_TITLE_MAX_LENGTH = 512; // title VARCHAR(512)
const AGENDA_CITY_MAX_LENGTH = 512; // city VARCHAR(512)
const AGENDA_DATE_MAX_LENGTH = 32; // date VARCHAR(32)
const DURATION_HOURS_MAX = 9_999.99; // duration_in_hours DECIMAL(6,2)
// tb_travel_agenda_file
const FILE_UUID_MAX_LENGTH = 36; // uuid VARCHAR(36)
const FILE_TG_SHORT_CODE_MAX_LENGTH = 16; // tg_short_code VARCHAR(16)
const FILE_NAME_MAX_LENGTH = 255; // name VARCHAR(255)
const FILE_MIME_TYPE_MAX_LENGTH = 100; // mime_type VARCHAR(100)
// tb_travel_itinerary_booking
const BOOKING_CATEGORY_MAX_LENGTH = 32; // category VARCHAR(32)
const BOOKING_ITEM_MAX_LENGTH = 512; // item VARCHAR(512)
const BOOKING_REMARKS_MAX_LENGTH = 128; // location VARCHAR(128) (holds `remarks`)
const BOOKING_LINK_MAX_LENGTH = 1024; // link VARCHAR(1024)
const BOOKING_PAYMENT_MAX_LENGTH = 256; // payment VARCHAR(256)
const BOOKING_DATE_MAX_LENGTH = 32; // start_date / end_date VARCHAR(32)
const BOOKING_FREE_CANCELLATION_MAX_LENGTH = 256; // free_cancellation VARCHAR(256)
const BOOKING_DEPOSIT_MAX_LENGTH = 128; // deposit VARCHAR(128)
// tb_travel_packing_item
const PACKING_LABEL_MAX_LENGTH = 255; // label VARCHAR(255)
const PACKING_CATEGORY_MAX_LENGTH = 50; // category VARCHAR(50)
// tb_travel_note_item
const NOTE_LABEL_MAX_LENGTH = 255; // label VARCHAR(255)
const NOTE_CATEGORY_MAX_LENGTH = 64; // category VARCHAR(64)
const NOTE_URL_MAX_LENGTH = 512; // url VARCHAR(512)
// Shared numeric ranges
const INT_MAX = 2_147_483_647; // INT columns (number_of_pax, duration_in_days, nights, quantity, sort_order, size_in_bytes)
const MONEY_MAX_ABS = 9_999_999_999.99; // budget / price DECIMAL(12,2)
const LATITUDE_MAX = 90;
const LONGITUDE_MAX = 180;

/** Images only: tgimage rejects anything else on upload. */
const IMAGE_MIME_PREFIX = "image/";
/** "HH:MM" (seconds tolerated), as sent by fndom's time picker and returned by the GET. */
const TIME_PATTERN = /^\d{1,2}:\d{2}(:\d{2})?$/;
const INTEGER_STRING_PATTERN = /^\d+$/;
const DECIMAL_STRING_PATTERN = /^-?\d+(\.\d+)?$/;
const AGENDA_LIST_TYPES = Object.values(AgendaListType);

const invalid = (field: string): never => {
  trace.line(`'${field}' invalid`);
  throw new Exceptions.InvalidRequest(field, "format");
};

const isBlank = (value: unknown) => value === undefined || value === null || value === "";

/**
 * Update semantics: an absent field (undefined) stays undefined, so the column is left alone; a field
 * that was sent is parsed, and a blank one comes back as null (stored as NULL).
 */
function ifPresent<T>(value: unknown, parse: (v: unknown) => T): T | undefined {
  return value === undefined ? undefined : parse(value);
}

/**
 * Agenda fields fndom may send in both spellings: the camelCase one it edits wins whenever it was sent
 * (even blank, so clearing a field clears it), else the snake_case one the GET returned.
 */
const either = (body: Body, camel: string, snake: string): unknown =>
  body[camel] !== undefined ? body[camel] : body[snake];

/** undefined/null → []; anything but an array → 400. */
function list(value: unknown, field: string): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : invalid(field);
}

function record(value: unknown, field: string): Body {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Body) : invalid(field);
}

/** undefined/null → null; otherwise an array of strings. */
function stringList(value: unknown, field: string): string[] | null {
  if (value === undefined || value === null) return null;
  const items = list(value, field);
  return items.every((v) => typeof v === "string") ? (items as string[]) : invalid(field);
}

/** Text for a NOT NULL column: may be blank (stored as ""), must fit the column; absent → undefined. */
const text = (value: unknown, field: string, max: number): string | undefined =>
  ifPresent(value, (v) => V.optionalText(v, field, max) ?? "");

/** Nullable text column: absent → undefined, blank → null. */
const optionalText = (value: unknown, field: string, max: number) =>
  ifPresent(value, (v) => V.optionalText(v, field, max));

/**
 * A number (or a numeric string: DECIMAL columns come back from the GET as strings and fndom
 * sends them back unchanged). Blank → null.
 */
function optionalNumber(
  value: unknown,
  field: string,
  { min, max, integer }: { min: number; max: number; integer?: boolean },
): number | null {
  if (isBlank(value)) return null;
  const pattern = integer ? INTEGER_STRING_PATTERN : DECIMAL_STRING_PATTERN;
  const n = typeof value === "number" ? value : typeof value === "string" && pattern.test(value) ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) return invalid(field);
  return n;
}

/** Row id from the client (number, or a digit string after fndom's `String(agendaId)`). Blank/0 → null (new row). */
function optionalId(value: unknown, field: string): number | null {
  return optionalNumber(value, field, { min: 0, max: Number.MAX_SAFE_INTEGER, integer: true }) || null;
}

function idList(value: unknown, field: string): number[] {
  return list(value, field).map((v) => optionalId(v, field) ?? invalid(field));
}

/**
 * Booleans; also 0/1 because the GET returns TINYINT columns (`unknown_time`) and fndom echoes them.
 * Absent → undefined (unchanged / column default), null → false.
 */
function flag(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === null) return false;
  if (typeof value === "boolean") return value;
  if (value === 0 || value === 1) return value === 1;
  return invalid(field);
}

function optionalTime(value: unknown, field: string): string | null {
  if (isBlank(value)) return null;
  return typeof value === "string" && TIME_PATTERN.test(value) ? value : invalid(field);
}

/** Absent → undefined; null → null (clears both columns). */
function coordinates(value: unknown): CoordinatesDto | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const c = record(value, "coordinates");
  const lat = optionalNumber(c.lat, "coordinates", { min: -LATITUDE_MAX, max: LATITUDE_MAX });
  const lng = optionalNumber(c.lng, "coordinates", { min: -LONGITUDE_MAX, max: LONGITUDE_MAX });
  return lat === null || lng === null ? invalid("coordinates") : { lat, lng };
}

/**
 * `cityRaw` as a string[]: fndom sends an array for new items, and items loaded from the GET
 * carry the stored JSON string in `city_raw`. Unparseable or empty → null.
 */
export function normaliseCityRaw(value: unknown): string[] | null {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return Array.isArray(parsed) && parsed.length && parsed.every((v) => typeof v === "string") ? parsed : null;
}

/** The access code is compared exactly, so it is not trimmed. */
function challengeCode(value: unknown): string | null {
  if (isBlank(value)) return null;
  return typeof value === "string" && charLength(value) <= CHALLENGE_MAX_LENGTH ? value : invalid("challenge");
}

export function validateAgendaFileBody(value: unknown): AgendaFileBody {
  const f = record(value, "_filesToInsert");
  const mimeType = V.requiredText(f.mimeType, "mimeType", FILE_MIME_TYPE_MAX_LENGTH);
  if (!mimeType.toLowerCase().startsWith(IMAGE_MIME_PREFIX)) invalid("mimeType");
  return {
    uuid: V.requiredText(f.uuid, "uuid", FILE_UUID_MAX_LENGTH),
    tgShortCode: V.requiredText(f.tgShortCode, "tgShortCode", FILE_TG_SHORT_CODE_MAX_LENGTH),
    mimeType,
    name: V.optionalText(f.name, "name", FILE_NAME_MAX_LENGTH),
    sizeInBytes: optionalNumber(f.sizeInBytes, "sizeInBytes", { min: 0, max: INT_MAX, integer: true }),
  };
}

/** Accepts both the camelCase fields fndom edits and the snake_case ones the GET returns. */
export function validateAgendaItemBody(value: unknown): AgendaItemBody {
  const a = record(value, "agendaItems");
  const listType = either(a, "listType", "list_type");
  if (!isBlank(listType)) V.oneOf(listType, AGENDA_LIST_TYPES, "listType", "(O)");
  const number = (v: unknown, field: string, range: { min: number; max: number; integer?: boolean }) =>
    ifPresent(v, (x) => optionalNumber(x, field, range));
  return {
    id: optionalId(a.id, "agendaItems.id"),
    category: optionalText(a.category, "category", AGENDA_CATEGORY_MAX_LENGTH),
    listType: ifPresent(listType, (v) => (isBlank(v) ? null : (v as AgendaListType))),
    title: text(a.title, "title", AGENDA_TITLE_MAX_LENGTH),
    desc: ifPresent(a.desc, (v) => (isBlank(v) ? null : typeof v === "string" ? v : invalid("desc"))),
    city: optionalText(a.city, "city", AGENDA_CITY_MAX_LENGTH),
    cityRaw: ifPresent(either(a, "cityRaw", "city_raw"), normaliseCityRaw),
    coordinates: coordinates(a.coordinates),
    startTime: ifPresent(either(a, "startTime", "start_time"), (v) => optionalTime(v, "startTime")),
    endTime: ifPresent(either(a, "endTime", "end_time"), (v) => optionalTime(v, "endTime")),
    durationInHours: number(either(a, "durationInHours", "duration_in_hours"), "durationInHours", {
      min: 0,
      max: DURATION_HOURS_MAX,
    }),
    unknownTime: flag(either(a, "unknownTime", "unknown_time"), "unknownTime"),
    budget: number(a.budget, "budget", { min: -MONEY_MAX_ABS, max: MONEY_MAX_ABS }),
    day: number(a.day, "day", { min: 0, max: Number.MAX_SAFE_INTEGER, integer: true }),
    date: optionalText(a.date, "date", AGENDA_DATE_MAX_LENGTH),
    filesToInsert: list(a._filesToInsert, "_filesToInsert").map((f) => validateAgendaFileBody(f)),
  };
}

export function validateBookingBody(value: unknown): BookingBody {
  const b = record(value, "bookings");
  const number = (v: unknown, field: string, range: { min: number; max: number; integer?: boolean }) =>
    ifPresent(v, (x) => optionalNumber(x, field, range));
  return {
    id: optionalId(b.id, "bookings.id"),
    category: optionalText(b.category, "category", BOOKING_CATEGORY_MAX_LENGTH),
    item: text(b.item, "item", BOOKING_ITEM_MAX_LENGTH),
    remarks: optionalText(b.remarks, "remarks", BOOKING_REMARKS_MAX_LENGTH),
    link: optionalText(b.link, "link", BOOKING_LINK_MAX_LENGTH),
    payment: optionalText(b.payment, "payment", BOOKING_PAYMENT_MAX_LENGTH),
    startDate: optionalText(b.startDate, "startDate", BOOKING_DATE_MAX_LENGTH),
    endDate: optionalText(b.endDate, "endDate", BOOKING_DATE_MAX_LENGTH),
    nights: number(b.nights, "nights", { min: 0, max: INT_MAX, integer: true }),
    price: number(b.price, "price", { min: -MONEY_MAX_ABS, max: MONEY_MAX_ABS }),
    booked: flag(b.booked, "booked"),
    freeCancellation: optionalText(b.freeCancellation, "freeCancellation", BOOKING_FREE_CANCELLATION_MAX_LENGTH),
    breakfast: flag(b.breakfast, "breakfast"),
    deposit: optionalText(b.deposit, "deposit", BOOKING_DEPOSIT_MAX_LENGTH),
    paxBreakdown: ifPresent(b.paxBreakdown, (v) => (isBlank(v) ? null : record(v, "paxBreakdown"))),
    sortOrder: number(b.sortOrder, "sortOrder", { min: -INT_MAX, max: INT_MAX, integer: true }),
  };
}

export function validatePackingItemBody(value: unknown): PackingItemBody {
  const p = record(value, "packingItems");
  return {
    id: optionalId(p.id, "packingItems.id"),
    label: text(p.label, "label", PACKING_LABEL_MAX_LENGTH),
    category: optionalText(p.category, "category", PACKING_CATEGORY_MAX_LENGTH),
    packed: flag(p.packed, "packed"),
    quantity: ifPresent(p.quantity, (v) => optionalNumber(v, "quantity", { min: 0, max: INT_MAX, integer: true })),
  };
}

export function validateNoteItemBody(value: unknown): NoteItemBody {
  const n = record(value, "noteItems");
  return {
    id: optionalId(n.id, "noteItems.id"),
    label: text(n.label, "label", NOTE_LABEL_MAX_LENGTH),
    category: optionalText(n.category, "category", NOTE_CATEGORY_MAX_LENGTH),
    url: optionalText(n.url, "url", NOTE_URL_MAX_LENGTH),
    done: flag(n.done, "done"),
  };
}

/** Trip fields + child lists shared by create and update. Unknown fields (fndom sends its whole store) are ignored. */
function validateFields(body: Body): ItineraryFieldsBody {
  const count = (v: unknown, field: string) =>
    ifPresent(v, (x) => optionalNumber(x, field, { min: 0, max: INT_MAX, integer: true }));
  const timestamp = (v: unknown, field: string) =>
    ifPresent(v, (x) => optionalNumber(x, field, { min: 0, max: Number.MAX_SAFE_INTEGER, integer: true }));
  return {
    destination: optionalText(body.destination, "destination", DESTINATION_MAX_LENGTH),
    destinationRaw: ifPresent(body.destinationRaw, (v) => stringList(v, "destinationRaw")),
    country: optionalText(body.country, "country", COUNTRY_MAX_LENGTH),
    numberOfPax: count(body.numberOfPax, "numberOfPax"),
    itineraryDateRaw: ifPresent(body.itineraryDateRaw, (v) => stringList(v, "itineraryDateRaw")),
    startDate: timestamp(body.startDate, "startDate"),
    endDate: timestamp(body.endDate, "endDate"),
    unknownDate: flag(body.unknownDate, "unknownDate"),
    durationInDays: count(body.durationInDays, "durationInDays"),
    agendaItems: list(body.agendaItems, "agendaItems").map((a) => validateAgendaItemBody(a)),
    bookings: list(body.bookings, "bookings").map((b) => validateBookingBody(b)),
    packingItems: list(body.packingItems, "packingItems").map((p) => validatePackingItemBody(p)),
    noteItems: list(body.noteItems, "noteItems").map((n) => validateNoteItemBody(n)),
  };
}

/** `POST /itinerary` */
export function validateCreateBody(body: Body): ItineraryCreateBody {
  return {
    ...validateFields(body),
    idempotencyKey: V.optionalText(body.idempotencyKey, "idempotencyKey", IDEMPOTENCY_KEY_MAX_LENGTH),
    sessionTitle: V.requiredText(body.sessionTitle, "sessionTitle", SESSION_TITLE_MAX_LENGTH),
    challenge: challengeCode(body.challenge),
    paxNames: stringList(body.paxNames, "paxNames"),
  };
}

/** `POST /itinerary/:sessionId/update`. `_agendaIdsToUpdate` is ignored: every agenda item with an id is updated. */
export function validateUpdateBody(body: Body): ItineraryUpdateBody {
  return {
    ...validateFields(body),
    sessionTitle: V.optionalText(body.sessionTitle, "sessionTitle", SESSION_TITLE_MAX_LENGTH),
    challenge: body.challenge === undefined ? undefined : challengeCode(body.challenge),
    paxNames: body.paxNames === undefined ? undefined : (stringList(body.paxNames, "paxNames") ?? []),
    agendaIdsToDelete: idList(body._agendaIdsToDelete, "_agendaIdsToDelete"),
    bookingIdsToDelete: idList(body._bookingIdsToDelete, "_bookingIdsToDelete"),
    packingIdsToDelete: idList(body._packingIdsToDelete, "_packingIdsToDelete"),
    noteIdsToDelete: idList(body._noteIdsToDelete, "_noteIdsToDelete"),
  };
}

/** `POST /itinerary/challenge` */
export function validateChallengeBody(body: Body): ItineraryChallengeBody {
  const shortCode = V.requiredText(body.shortCode, "shortCode", SHORT_CODE_MAX_LENGTH);
  V.requiredString(body.challenge, "challenge");
  const challenge = body.challenge as string;
  if (!challenge || charLength(challenge) > CHALLENGE_MAX_LENGTH) invalid("challenge");
  return { shortCode, challenge };
}
