import { Exceptions } from "../exceptions/AppExceptions.js";
import { charLength, StructuralValidationUtilities as V } from "../utils/StructuralValidationUtilities.js";
import {
  AVATAR_COLOURS,
  AVATAR_PARTS,
  COLOUR_PATTERN,
  COUPLE_EMAIL_MAX_LENGTH,
  MAX_EXTRAS,
  MAX_GUESTS_TOTAL,
  MAX_PLAYED_AGO_MS,
  MAX_TABLE_COUNT,
  MAX_WISHES,
  NICKNAME_MAX_LENGTH,
  PRIVATE_TEXT_MAX_LENGTH,
  PUBLIC_TEXT_MAX_LENGTH,
  SCENE_MAX_COORDINATE,
  SCENE_MAX_ELAPSED_MS,
  SCENE_MAX_NOTES,
  SCENE_MAX_REMAINING_MS,
  SCENE_MAX_SIZE,
  SCENE_MAX_VERSION,
  SCENE_MIN_SIZE,
  TITLE_MAX_LENGTH,
  WISH_EN_MAX_LENGTH,
  WISH_ID_PATTERN,
  WISH_ZH_MAX_LENGTH,
} from "./Guestbook.constants.js";
import {
  GuestbookAvatar,
  GuestbookAvatarBody,
  GuestbookCoupleEmailBody,
  GuestbookCreateBody,
  GuestbookUnlockBody,
  GuestbookCueBody,
  GUESTBOOK_CUES,
  GuestbookCue,
  GuestbookEventBody,
  GuestbookExtrasBody,
  GuestbookJoinBody,
  GuestbookMessageBody,
  GuestbookMoment,
  GuestbookStage,
  GUESTBOOK_PLAYED,
  GUESTBOOK_STAGES,
  isGuestbookMoment,
  GuestbookPlayed,
  GuestbookWish,
  PlayedReport,
  SceneFrame,
  SceneStage,
  SceneMoment,
  SceneNote,
  ScenePosition,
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
    avatar: validateAvatar(body.avatar),
    consentVersion: body.consentVersion,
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

/** A ready-made choice is its id alone; the owner's own needs words in at least one language. */
function validateWish(value: unknown): GuestbookWish {
  if (!value || typeof value !== "object") throw new Exceptions.InvalidRequest("wishes", "format");
  const { id, icon, en, zh } = value as Record<string, unknown>;
  if (id !== undefined) {
    V.regex(id, WISH_ID_PATTERN, "wishes");
    return { id: id as string };
  }
  V.regex(icon, WISH_ID_PATTERN, "wishes");
  const english = textField(en, "wishes", WISH_EN_MAX_LENGTH);
  const chinese = textField(zh, "wishes", WISH_ZH_MAX_LENGTH);
  if (!english && !chinese) throw new Exceptions.InvalidRequest("wishes", "mandatory");
  return { icon: icon as string, ...(english && { en: english }), ...(chinese && { zh: chinese }) };
}

function validateWishes(value: unknown): GuestbookWish[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || !value.length) throw new Exceptions.InvalidRequest("wishes", "format");
  if (value.length > MAX_WISHES) throw new Exceptions.InvalidRequest("wishes", "limit");
  return value.map(validateWish);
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
  if (body.wishes !== undefined) event.wishes = validateWishes(body.wishes);
  return event;
}

/** Lower case, as accounts keep theirs, so the two compare. */
function coupleEmail(value: unknown): string {
  const email = typeof value === "string" ? value.trim() : value;
  V.requiredEmail(email, "coupleEmail");
  return V.requiredText(email, "coupleEmail", COUPLE_EMAIL_MAX_LENGTH).toLowerCase();
}

export function validateCreateBody(body: Record<string, unknown> = {}): GuestbookCreateBody {
  const isCouple = body.isCouple ?? false;
  V.boolean(isCouple, "isCouple");
  return {
    ...validateEventBody(body),
    consentVersion: body.consentVersion,
    isCouple: isCouple as boolean,
    ...(!isCouple && { coupleEmail: coupleEmail(body.coupleEmail) }),
  };
}

export function validateCoupleEmailBody(body: Record<string, unknown> = {}): GuestbookCoupleEmailBody {
  return { coupleEmail: coupleEmail(body.coupleEmail) };
}

export function validateUnlockBody(body: Record<string, unknown> = {}): GuestbookUnlockBody {
  V.regex(body.code, /^\d{6}$/, "code");
  return { code: body.code as string };
}

export function validateCueBody(body: Record<string, unknown> = {}): GuestbookCueBody {
  V.oneOf(body.cue, GUESTBOOK_CUES, "cue");
  return { cue: body.cue as GuestbookCue };
}

export function validateExtrasBody(body: Record<string, unknown> = {}): GuestbookExtrasBody {
  V.required(body.avatars, "avatars");
  if (!Array.isArray(body.avatars)) throw new Exceptions.InvalidRequest("avatars", "format");
  if (body.avatars.length > MAX_EXTRAS) throw new Exceptions.InvalidRequest("avatars", "limit");
  return { avatars: body.avatars.map(validateAvatar) };
}

export function validateIdParam(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new Exceptions.InvalidRequest("id", "format");
  return id;
}

// ── Room view: frames from the wall. A bad one is ignored, never answered, so these return null. ──

const isNumber = (value: unknown, min: number, max: number): boolean =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
const isInteger = (value: unknown, min: number, max: number): boolean =>
  Number.isInteger(value) && isNumber(value, min, max);
const isId = (value: unknown): boolean => isInteger(value, 1, Number.MAX_SAFE_INTEGER);
const isFlag = (value: unknown): boolean => value === 0 || value === 1;

const isTuple = (value: unknown, min: number, max = min): value is unknown[] =>
  Array.isArray(value) && value.length >= min && value.length <= max;

function isListOf<T>(value: unknown, max: number, isItem: (item: unknown) => boolean): value is T[] {
  return Array.isArray(value) && value.length <= max && value.every(isItem);
}

const isPosition = (value: unknown): boolean =>
  isTuple(value, 3, 5) &&
  isId(value[0]) &&
  isInteger(value[1], 0, SCENE_MAX_COORDINATE) &&
  isInteger(value[2], 0, SCENE_MAX_COORDINATE) &&
  value.slice(3).every((ms) => isNumber(ms, 0, SCENE_MAX_REMAINING_MS));

const isMomentName = (value: unknown): value is GuestbookMoment | "" => value === "" || isGuestbookMoment(value);

const isMoment = (value: unknown): value is SceneMoment =>
  isTuple(value, 3) &&
  isMomentName(value[0]) &&
  isNumber(value[1], 0, SCENE_MAX_ELAPSED_MS) &&
  (value[2] === 0 || isId(value[2]));

const isNote = (value: unknown): boolean =>
  isTuple(value, 3) && isId(value[0]) && isFlag(value[1]) && isNumber(value[2], 0, SCENE_MAX_REMAINING_MS);

/** A wall's word on where its couple are; null when it is no such thing. */
export const parseStage = (value: unknown): GuestbookStage | null =>
  GUESTBOOK_STAGES.includes(value as GuestbookStage) ? (value as GuestbookStage) : null;

const isSceneStage = (value: unknown): value is SceneStage =>
  isTuple(value, 2) && !!parseStage(value[0]) && isListOf<number>(value[1], MAX_GUESTS_TOTAL + MAX_EXTRAS, isId);

const isSize = (value: unknown): value is [number, number] =>
  isTuple(value, 2) && value.every((side) => isNumber(side, SCENE_MIN_SIZE, SCENE_MAX_SIZE));

/**
 * A wall's `scene` message, rebuilt from its known fields; null when anything in it is wrong. Whether the
 * ids are of this guestbook is checked against the cache (Guestbook.screen.ts).
 */
export function parseSceneFrame(message: Record<string, unknown>): SceneFrame | null {
  const { v, full, off, size, p, moment, evening, notes, stage } = message;
  if (!isInteger(v, 1, SCENE_MAX_VERSION)) return null;
  for (const flag of [full, off, evening]) if (flag !== undefined && typeof flag !== "boolean") return null;
  const frame: SceneFrame = { v: v as number, full: full === true };
  if (off !== undefined) frame.off = off as boolean;

  if (size !== undefined) {
    if (!isSize(size)) return null;
    frame.size = size;
  }
  if (p !== undefined) {
    if (!isListOf<ScenePosition>(p, MAX_GUESTS_TOTAL + MAX_EXTRAS, isPosition)) return null;
    frame.p = p;
  }
  if (moment !== undefined) {
    if (!isMoment(moment)) return null;
    frame.moment = moment;
  }
  if (evening !== undefined) frame.evening = evening as boolean;
  if (stage !== undefined) {
    if (!isSceneStage(stage)) return null;
    frame.stage = stage;
  }
  if (notes !== undefined) {
    if (!isListOf<SceneNote>(notes, SCENE_MAX_NOTES, isNote)) return null;
    frame.notes = notes;
  }
  // a full picture cannot be drawn without knowing the screen it was laid out on
  return frame.full && !frame.size ? null : frame;
}

/** A wall's `played` message; null when anything in it is wrong, as with `scene`. */
export function parsePlayedReport(message: Record<string, unknown>): PlayedReport | null {
  const { cue, catcher = 0, ago = 0, id } = message;
  if (!GUESTBOOK_PLAYED.includes(cue as GuestbookPlayed)) return null;
  if (catcher !== 0 && !isId(catcher)) return null;
  if (!isNumber(ago, 0, MAX_PLAYED_AGO_MS)) return null;
  if (id !== undefined && !isId(id)) return null;
  const played = { cue: cue as GuestbookPlayed, catcherId: (catcher as number) || null, agoMs: ago as number };
  return id === undefined ? played : { ...played, id: id as number };
}
