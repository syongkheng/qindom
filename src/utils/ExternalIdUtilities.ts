import crypto from "crypto";

// The external id: what clients and logs see instead of a row's auto-increment id (CODING_STYLE §4b, §7).

export const EXTERNAL_ID_LENGTH = 8;
export const EXTERNAL_ID_PATTERN = /^[A-Za-z0-9]{8}$/;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const HAS_LETTER = /[A-Za-z]/;

/**
 * 8 random characters, always with at least one letter: eight digits can read as a phone number, which
 * `LogSanitizer` masks. `randomInt(max)` returns 0 up to `max` - 1.
 */
export function generateExternalId(randomInt: (max: number) => number = (max) => crypto.randomInt(max)): string {
  for (;;) {
    const id = Array.from({ length: EXTERNAL_ID_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    if (HAS_LETTER.test(id)) return id;
  }
}
