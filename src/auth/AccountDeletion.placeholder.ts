// What a deleted account's personal fields are overwritten with, and the reservation of that shape.

/** Nobody may sign up or rename to anything that reads like a deleted account's placeholder. */
export const DELETED_PREFIX = "!deleted";

/** `!deleted_<13-digit ms>_<external id>`: 31 characters, so it fits every column it is written to. */
export function deletedPlaceholder(now: number, externalId: string): string {
  return `${DELETED_PREFIX}_${now}_${externalId}`;
}

/** Whether a stored value is what a deleted account's field was overwritten with. */
export function isDeletedPlaceholder(value: string): boolean {
  return /^!deleted_\d{13}_[A-Za-z0-9]{8}$/.test(value);
}

/**
 * Whether `value` reads like a placeholder, ignoring case, accents, invisible characters and full-width
 * forms: an approximation of what the column collation treats as equal, not the same rules.
 */
export function isReservedForDeleted(value: string): boolean {
  return value
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, "")
    .toLowerCase()
    .startsWith(DELETED_PREFIX);
}
