import crypto from "crypto";
import { getNoteKey } from "./Guestbook.notes.js";

// The couple's proof of consent: a picture or PDF, kept in the audit table sealed under a key of its own
// (derived from the note key) and tied to the recovery and guestbook it was given for.

export const MAX_PROOF_BYTES = 5 * 1024 * 1024;

const CIPHER = "aes-256-gcm";
const KEY_LABEL = "guestbook-recovery-proof";
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** How each accepted kind of file begins. The name and extension are not trusted. */
const SIGNATURES: readonly { mime: string; bytes: Buffer }[] = [
  { mime: "image/jpeg", bytes: Buffer.from([0xff, 0xd8, 0xff]) },
  { mime: "image/png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { mime: "application/pdf", bytes: Buffer.from("%PDF-", "ascii") },
];

export const proofMime = (file: Buffer): string | null =>
  SIGNATURES.find(({ bytes }) => file.subarray(0, bytes.length).equals(bytes))?.mime ?? null;

export const proofSha256 = (file: Buffer): string => crypto.createHash("sha256").update(file).digest("hex");

/** Which recovery a stored proof belongs to. */
export interface ProofContext {
  requestId: string;
  eventId: number;
}

const context = ({ requestId, eventId }: ProofContext) => Buffer.from(`${KEY_LABEL}:${requestId}:${eventId}`);

function proofKey(): Buffer {
  const key = getNoteKey();
  if (!key) throw new Error("no note key");
  return crypto.createHmac("sha256", key).update(KEY_LABEL).digest();
}

/** iv, tag, ciphertext. */
export function sealProof(file: Buffer, about: ProofContext): Buffer {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(CIPHER, proofKey(), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(context(about));
  const sealed = Buffer.concat([cipher.update(file), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]);
}

/** Throws when it was stored for something else, altered, or sealed under another key. */
export function openProof(sealed: Buffer, about: ProofContext): Buffer {
  const decipher = crypto.createDecipheriv(CIPHER, proofKey(), sealed.subarray(0, IV_BYTES), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(context(about));
  decipher.setAuthTag(sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(sealed.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
}
