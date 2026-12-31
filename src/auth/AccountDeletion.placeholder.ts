// What a deleted account's personal fields are overwritten with, and the reservation of that shape.

/** Nobody may sign up or rename to anything that reads like a deleted account's placeholder. */
export const DELETED_PREFIX = "!deleted";

/** `!deleted_<13-digit ms>_<external id>`: 31 characters, so it fits every column it is written to. */
export function deletedPlaceholder(now: number, externalId: string): string {
  return `${DELETED_PREFIX}_${now}_${externalId}`;
}

/**
 * Whether the database could read `value` as a placeholder: its collation ignores case, accents and
 * invisible characters, and NFKD folds the full-width look-alikes.
 */
export function isReservedForDeleted(value: string): boolean {
  return value
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, "")
    .toLowerCase()
    .startsWith(DELETED_PREFIX);
}
