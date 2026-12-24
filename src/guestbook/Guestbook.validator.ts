import { Exceptions } from "../exceptions/AppExceptions.js";
import { charLength, StructuralValidationUtilities as V } from "../utils/StructuralValidationUtilities.js";
import {
  AVATAR_COLOURS,
  AVATAR_PARTS,
  COLOUR_PATTERN,
  ENTRANCE_TABLE_NO,
  MAX_TABLE_COUNT,
  NICKNAME_MAX_LENGTH,
  PRIVATE_TEXT_MAX_LENGTH,
  PUBLIC_TEXT_MAX_LENGTH,
  TITLE_MAX_LENGTH,
} from "./Guestbook.constants.js";
import {
  GuestbookAvatar,
  GuestbookAvatarBody,
  GuestbookEventBody,
  GuestbookJoinBody,
  GuestbookMessageBody,
} from "./Guestbook.types.js";

// Bidirectional overrides/isolates can reorder the text around them on the wall.
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/g;
/** Everything that renders as nothing on its own (spaces, controls, joiners, marks, blank fillers). */
const INVISIBLE = /[\s\p{C}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/**
 * Removes control characters (newlines survive only when `multiline`) and trims. Returns "" for text
 * with nothing visible. Zero-width joiners stay: emoji sequences need them.
 */
export function cleanText(value: string, multiline = false): string {
  const cleaned = value
    .replace(/\p{Surrogate}/gu, "") // lone halves only: utf8mb4 can't store them
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/\t/g, " ")
    .replace(/\n/g, multiline ? "\n" : " ")
    .replace(/(?!\n)\p{Cc}/gu, "")
    .replace(BIDI_CONTROLS, "")
    .trim();
  return cleaned.replace(INVISIBLE, "") ? cleaned : "";
}

function textField(value: unknown, field: string, max: number, multiline = false): string | null {
  if (value === undefined || value === null) return null;
  V.string(value, field);
  const cleaned = cleanText(value as string, multiline);
  if (charLength(cleaned) > max) throw new Exceptions.InvalidRequest(field, "format");
  return cleaned || null;
}

function requiredField(value: unknown, field: string, max: number): string {
  const cleaned = textField(value, field, max);
  if (!cleaned) throw new Exceptions.InvalidRequest(field, "mandatory");
  return cleaned;
}

function integerInRange(value: unknown, field: string, max: number): number {
  V.requiredNumber(value, field);
  const n = value as number;
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Exceptions.InvalidRequest(field, "format");
  return n;
}

/** The table comes from a QR link nobody types: anything unusable means the entrance, never an error. */
function tableOrEntrance(value: unknown): number {
  const n = Number.isInteger(value) ? (value as number) : ENTRANCE_TABLE_NO;
  return n >= 1 && n <= MAX_TABLE_COUNT ? n : ENTRANCE_TABLE_NO;
}

/** Rebuilds the avatar from allow-listed part ids and `#rrggbb` colours; unknown keys are dropped. */
export function validateAvatar(value: unknown): GuestbookAvatar {
  V.required(value, "avatar");
  if (typeof value !== "object" || Array.isArray(value)) throw new Exceptions.InvalidRequest("avatar", "format");
  const raw = value as Record<string, unknown>;
  const avatar: Record<string, string> = {};
  for (const [part, ids] of Object.entries(AVATAR_PARTS)) {
    V.oneOf(raw[part], ids, "avatar");
    avatar[part] = raw[part] as string;
  }
  for (const key of AVATAR_COLOURS) {
    V.regex(raw[key], COLOUR_PATTERN, "avatar");
    avatar[key] = (raw[key] as string).toLowerCase();
  }
  return avatar as GuestbookAvatar;
}

export function validateJoinBody(body: Record<string, unknown> = {}): GuestbookJoinBody {
  return {
    nickname: requiredField(body.nickname, "nickname", NICKNAME_MAX_LENGTH),
    tableNo: tableOrEntrance(body.tableNo),
    avatar: validateAvatar(body.avatar),
  };
}

export function validateAvatarBody(body: Record<string, unknown> = {}): GuestbookAvatarBody {
  return { avatar: validateAvatar(body.avatar) };
}

export function validateMessageBody(body: Record<string, unknown> = {}): GuestbookMessageBody {
  const publicText = textField(body.publicText, "publicText", PUBLIC_TEXT_MAX_LENGTH);
  const privateText = textField(body.privateText, "privateText", PRIVATE_TEXT_MAX_LENGTH, true);
  if (!publicText && !privateText) throw new Exceptions.InvalidRequest("publicText", "mandatory");
  return { publicText, privateText };
}

export function validateEventBody(body: Record<string, unknown> = {}): GuestbookEventBody {
  const event: GuestbookEventBody = {};
  if (body.title !== undefined) event.title = requiredField(body.title, "title", TITLE_MAX_LENGTH);
  if (body.tableCount !== undefined) {
    event.tableCount = integerInRange(body.tableCount, "tableCount", MAX_TABLE_COUNT);
  }
  for (const key of ["isOpen", "isPaused"] as const) {
    if (body[key] === undefined) continue;
    V.boolean(body[key], key);
    event[key] = body[key] as boolean;
  }
  return event;
}

export function validateIdParam(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new Exceptions.InvalidRequest("id", "format");
  return id;
}
