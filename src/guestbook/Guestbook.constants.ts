export const GUESTBOOK_EVENT_TABLE = "tb_guestbook_event";
export const GUESTBOOK_GUEST_TABLE = "tb_guestbook_guest";
export const GUESTBOOK_MESSAGE_TABLE = "tb_guestbook_message";

/** Live guestbooks per account, and ever created (deleted ones keep their rows). */
export const MAX_GUESTBOOKS_PER_USER = 5;
export const MAX_GUESTBOOKS_EVER_PER_USER = 50;
export const MAX_TABLE_COUNT = 50;
/** `table_no` of a guest with no table: no QR table, or that table was full. */
export const ENTRANCE_TABLE_NO = 0;
/** A table the count no longer reaches is the entrance too. Stored numbers are kept, so raising it back reseats them. */
export const seatOf = (tableNo: number, tableCount: number): number =>
  tableNo <= tableCount ? tableNo : ENTRANCE_TABLE_NO;
export const MAX_GUESTS_PER_TABLE = 20;
export const MAX_GUESTS_TOTAL = 500;
export const MAX_MESSAGES_PER_GUEST = 3;

// Column widths, in characters. Keep in sync with the migration and fndom's inputs.
export const TITLE_MAX_LENGTH = 100;
export const NICKNAME_MAX_LENGTH = 20;
export const PUBLIC_TEXT_MAX_LENGTH = 100;
export const PRIVATE_TEXT_MAX_LENGTH = 500;

/** Guests send a nickname, an avatar and short messages; the owner a few settings. */
export const GUESTBOOK_BODY_LIMIT = "8kb";

/** Join token and wall key: 24 random bytes as 48 hex chars (hex, because the column collation ignores case). */
export const SECRET_BYTES = 24;
export const SECRET_PATTERN = /^[a-f0-9]{48}$/;

export const GUEST_TOKEN_HEADER = "x-guest-token";
export const WALL_KEY_HEADER = "x-wall-key";

/** Avatar part ids (allow-list). Keep in sync with fndom's sprite assets and docs/guestbook-protocol.md. */
export const AVATAR_PARTS = {
  hair: ["short", "long", "bob", "bun", "ponytail", "curly", "spiky", "bald"],
  top: ["tshirt", "shirt", "suit", "dress", "hoodie"],
  bottom: ["trousers", "shorts", "skirt"],
  accessory: ["none", "glasses", "cap", "flower", "bowtie"],
} as const;
export const AVATAR_COLOURS = ["skinColor", "hairColor", "topColor", "bottomColor"] as const;
export const COLOUR_PATTERN = /^#[0-9a-fA-F]{6}$/;

/**
 * Guest and wall requests: everything under /guestbook except the owner's /guestbook/admin. They aren't pushed to
 * the Telegram request log.
 */
export const isGuestbookPath = (path: string): boolean => /^\/guestbook(\/|$)/i.test(path);

export const isGuestbookPublicPath = (path: string): boolean => /^\/guestbook(?!\/admin(\/|$))(\/|$)/i.test(path);
