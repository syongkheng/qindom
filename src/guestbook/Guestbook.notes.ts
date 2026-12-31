import crypto from "crypto";
import jwt from "jsonwebtoken";
import { getJwtSecret, JWT_ALGORITHM } from "../token/Token.service.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { logger } from "../utils/logging/Logger.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { Time } from "../constants/Time.js";
import type { ITB_GUESTBOOK_MESSAGE } from "../models/databases/tb_guestbook_message.js";

// Secret notes: encrypted at rest, and opened only through an unlock the couple earned with an emailed code,
// or through the operator's audited recovery (`recoveryUnlock`). `openNote` is the one place a note is decrypted.

export const NOTE_KEY_ENV = "GUESTBOOK_NOTE_KEY";
export const UNLOCK_TTL_MS = 30 * Time.MINUTE_MS;

const KEY_PATTERN = /^[a-f0-9]{64}$/i;
const CIPHER = "aes-256-gcm";
const PREFIX = "v1:";
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Its own key, so an unlock can never pass as a session or step-up token, or the other way round. */
const UNLOCK_KEY_LABEL = "guestbook-note-unlock";

/** The key that encrypts notes (64 hex characters in the env); null when it is missing or malformed. */
export function getNoteKey(): Buffer | null {
  const value = process.env[NOTE_KEY_ENV]?.trim();
  return value && KEY_PATTERN.test(value) ? Buffer.from(value, "hex") : null;
}

/** Ties a note to its guestbook and guest, so that one moved to another row does not open. */
const noteContext = (eventId: number, guestId: number) => Buffer.from(`guestbook-note:${eventId}:${guestId}`);

export function sealNote(text: string, eventId: number, guestId: number): string {
  const key = getNoteKey();
  if (!key) throw new Exceptions.NotesUnavailable();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(noteContext(eventId, guestId));
  const sealed = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64");
}

/** Who an unlock is for: it holds for this account, session, guestbook and couple email only. */
export interface UnlockBinding {
  userId: number;
  /** What the unlock token and the log carry instead of `userId`. */
  externalId: string;
  sessionToken: string;
  eventId: number;
  coupleEmail: string;
}

/** Leave to open a guestbook's notes. Only `verifyUnlock` and `recoveryUnlock` make one. */
export interface NoteUnlock {
  readonly eventId: number;
}

const verified = new WeakSet<NoteUnlock>();

function grant(eventId: number): NoteUnlock {
  const unlock = Object.freeze({ eventId });
  verified.add(unlock);
  return unlock;
}

const unlockKey = () => crypto.createHmac("sha256", getJwtSecret()).update(UNLOCK_KEY_LABEL).digest();

const claimsOf = ({ externalId, sessionToken, eventId, coupleEmail }: UnlockBinding) => ({
  id: externalId,
  sid: sha256Hex(sessionToken),
  book: eventId,
  couple: sha256Hex(coupleEmail),
});

export function signUnlock(binding: UnlockBinding): string {
  return jwt.sign(claimsOf(binding), unlockKey(), {
    algorithm: JWT_ALGORITHM,
    expiresIn: UNLOCK_TTL_MS / Time.SECOND_MS,
  });
}

/** Null unless the token is unexpired and was made for exactly this. The caller checks who the couple are now. */
export function verifyUnlock(token: unknown, binding: UnlockBinding): NoteUnlock | null {
  if (typeof token !== "string" || !token || !binding.sessionToken) return null;
  try {
    const claims = jwt.verify(token, unlockKey(), { algorithms: [JWT_ALGORITHM] }) as jwt.JwtPayload;
    const matches = Object.entries(claimsOf(binding)).every(([name, value]) => claims[name] === value);
    if (!matches) return null;
  } catch {
    return null;
  }
  return grant(binding.eventId);
}

/**
 * The one way to open notes without the couple's unlock: the operator's recovery (`GuestbookRecovery.service.ts`).
 * `record` writes the audit row, and leave is given only once it has, so no note is opened without a trace.
 */
export async function recoveryUnlock(
  eventId: number,
  record: () => Promise<{ id?: number; event_id?: number | null }>,
): Promise<NoteUnlock> {
  const row = await record();
  if (!row?.id || row.event_id !== eventId) throw new Exceptions.NotesLocked();
  return grant(eventId);
}

type SealedRow = Pick<ITB_GUESTBOOK_MESSAGE, "id" | "event_id" | "guest_id" | "private_text">;

/** A note's words, given leave for its guestbook; null when it cannot be opened. */
export function openNote(unlock: NoteUnlock, row: SealedRow): string | null {
  if (!verified.has(unlock) || unlock.eventId !== row.event_id) throw new Exceptions.NotesLocked();
  try {
    const key = getNoteKey();
    const value = row.private_text ?? "";
    if (!key || !value.startsWith(PREFIX)) throw new Error("no key, or not a sealed note");
    const bytes = Buffer.from(value.slice(PREFIX.length), "base64");
    const decipher = crypto.createDecipheriv(CIPHER, key, bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(noteContext(row.event_id, row.guest_id));
    decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const opened = decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES));
    return Buffer.concat([opened, decipher.final()]).toString("utf8");
  } catch {
    // ids only: neither the words nor what is stored
    logger.warn("Guestbook.openNote", `A secret note could not be opened: message ${row.id} of ${row.event_id}`);
    return null;
  }
}
