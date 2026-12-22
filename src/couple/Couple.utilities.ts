import crypto from "crypto";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { ITB_COUPLE_GUEST } from "../models/databases/tb_couple_guest.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { CODE_ALPHABET, DELETED_MARK } from "./Couple.constants.js";
import { CoupleRsvpSettingsDto, CoupleSeatingSettingsDto, CoupleSiteContentDto, GuestStatus } from "./Couple.types.js";
import { DEFAULT_RSVP_SETTINGS } from "./Couple.validator.js";
import { DEFAULT_TABLE_CAPACITY } from "./Couple.constants.js";

// Small pure helpers shared by the couple services.

export const DEFAULT_SITE_CONTENT: CoupleSiteContentDto = {
  heroTagline: null,
  story: null,
  schedule: [],
  venueNotes: null,
  dressCode: null,
  faq: [],
  rsvpNote: null,
  partnerOneTitle: null,
  partnerTwoTitle: null,
};

export const DEFAULT_SEATING_SETTINGS: CoupleSeatingSettingsDto = {
  defaults: { capacity: DEFAULT_TABLE_CAPACITY, skipNumbers: false },
  babyChairTakesSeat: false,
  stage: null,
};

/** The `{ id, record_status: 'A' }` scope every write uses, so a soft-deleted row is never touched. */
export const activeRow = (id: number | undefined) => ({ id, record_status: RecordStatus.ACTIVE });

/** A JSON column → value; unreadable or missing → the fallback (a bad cell never breaks a whole list). */
export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export const parseRsvpSettings = (raw: string): CoupleRsvpSettingsDto => ({
  ...DEFAULT_RSVP_SETTINGS,
  ...parseJson<Partial<CoupleRsvpSettingsDto>>(raw, {}),
});

export const parseSiteContent = (raw: string): CoupleSiteContentDto => ({
  ...DEFAULT_SITE_CONTENT,
  ...parseJson<Partial<CoupleSiteContentDto>>(raw, {}),
});

export const parseSeatingSettings = (raw: string): CoupleSeatingSettingsDto => {
  const stored = parseJson<Partial<CoupleSeatingSettingsDto>>(raw, {});
  return {
    defaults: { ...DEFAULT_SEATING_SETTINGS.defaults, ...stored.defaults },
    babyChairTakesSeat: stored.babyChairTakesSeat ?? DEFAULT_SEATING_SETTINGS.babyChairTakesSeat,
    stage: stored.stage ?? null,
  };
};

/** A random code over `CODE_ALPHABET` (no look-alike characters). `randomInt` is injectable for tests. */
export function randomCode(
  length: number,
  randomInt: (max: number) => number = (max) => crypto.randomInt(max),
): string {
  let code = "";
  for (let i = 0; i < length; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/** `ResultSetHeader.affectedRows` of a raw UPDATE/DELETE (`KnexSqlUtilities.raw` returns the header). */
export function affectedRows(result: unknown): number {
  const count = (result as { affectedRows?: unknown } | null)?.affectedRows;
  return typeof count === "number" ? count : 0;
}

/**
 * The index name of a MySQL duplicate-key error (`uq_couple_guest_phone_active`), or null when `error`
 * is something else. `KnexSqlUtilities` wraps driver errors, keeping the original on `cause`.
 */
export function duplicateKeyName(error: unknown): string | null {
  const cause = (error as { cause?: unknown } | null)?.cause ?? error;
  const { code, sqlMessage } = (cause ?? {}) as { code?: unknown; sqlMessage?: unknown };
  if (code !== "ER_DUP_ENTRY" || typeof sqlMessage !== "string") return null;
  const key = /for key '([^']+)'/.exec(sqlMessage)?.[1] ?? "";
  return key.split(".").pop() ?? key;
}

type HeadcountRow = Pick<ITB_COUPLE_GUEST, "status" | "invited_seats" | "attending_count">;

/** Seats a party takes: attending → its count, pending → its invited seats, declined → 0. */
export function partyHeadcount(row: HeadcountRow): number {
  if (row.status === GuestStatus.DECLINED) return 0;
  if (row.status === GuestStatus.ATTENDING) return row.attending_count ?? row.invited_seats;
  return row.invited_seats;
}

/** Throws the one answer every "not yours / not valid here" station and ownership failure shares. */
export const forbidden = () => new Exceptions.ForbiddenAccess("Forbidden");

export const toBool = (value: number | boolean | null | undefined): boolean => value === 1 || value === true;
export const toNumberOrNull = (value: number | string | null | undefined): number | null =>
  value === null || value === undefined ? null : Number(value);

/**
 * Guest columns that identify someone, as they are once the guest (or the whole wedding) is deleted.
 * The row stays, so counts and RSVP history still add up, but nothing in it leads back to a person.
 */
export const ANONYMOUS_GUEST = {
  name: DELETED_MARK,
  party_names: "[]",
  email: null,
  phone: null,
  group_name: null,
  dietary_tags: "[]",
  dietary_notes: null,
  custom_answer: null,
  message: null,
  checked_in_by: null,
  angbao_recorded_by: null,
} as const;

/** A deleted wedding's slug: the public id without dashes, so the couple's names leave the row too (fits VARCHAR(40)). */
export const anonymousSlug = (uuid: string): string => `deleted-${uuid.replace(/-/g, "")}`.slice(0, 40);
