import { Time } from "../constants/Time.js";

export const GUESTBOOK_EVENT_TABLE = "tb_guestbook_event";
export const GUESTBOOK_GUEST_TABLE = "tb_guestbook_guest";
export const GUESTBOOK_MESSAGE_TABLE = "tb_guestbook_message";
export const GUESTBOOK_MOMENT_TABLE = "tb_guestbook_moment";
/** The audit of the operator's recovery of secret notes: insert-only (`GuestbookRecovery.audit.ts`). */
export const GUESTBOOK_NOTE_RECOVERY_TABLE = "tb_guestbook_note_recovery";

/** Live guestbooks per account, and ever created (deleted ones keep their rows). */
export const MAX_GUESTBOOKS_PER_USER = 5;
export const MAX_GUESTBOOKS_EVER_PER_USER = 50;
/** Tables drawn on the wall: scenery only, guests are not seated. */
export const MAX_TABLE_COUNT = 50;
export const MAX_GUESTS_TOTAL = 500;
export const MAX_MESSAGES_PER_GUEST = 3;
/** Notes for the couple alone (no public text), counted apart from the messages for the screen. */
export const MAX_SECRET_NOTES_PER_GUEST = 3;
/** Characters the owner adds for atmosphere. Not guests: nameless, not counted and not listed. */
export const MAX_EXTRAS = 40;
/**
 * The `table_no` that marks an extra's row. Guests have 0, or a table number from before seats were
 * dropped, which never went above `MAX_TABLE_COUNT`.
 */
export const EXTRA_TABLE_NO = 65_535;

// Column widths, in characters. Keep in sync with the migration and fndom's inputs.
export const TITLE_MAX_LENGTH = 100;
export const NICKNAME_MAX_LENGTH = 20;
export const PUBLIC_TEXT_MAX_LENGTH = 100;
export const PRIVATE_TEXT_MAX_LENGTH = 500;
/** `couple_email`, as wide as an account's email. */
export const COUPLE_EMAIL_MAX_LENGTH = 255;

/** The message choices offered on a guest's phone: as many as fit its screen. Keep in sync with fndom. */
export const MAX_WISHES = 6;
export const WISH_EN_MAX_LENGTH = 24;
export const WISH_ZH_MAX_LENGTH = 10;
/** Ready-made choices and icons are fndom's: only the form of their ids is checked. */
export const WISH_ID_PATTERN = /^[a-z]{1,16}$/;

/** Guests send a nickname, an avatar and short messages; the owner a few settings. */
export const GUESTBOOK_BODY_LIMIT = "8kb";

// Room view (the guest's phone following the big screen). Keep in sync with docs/guestbook-protocol.md.
/** A wall's frames: a full one with every guest is about 20 KB. */
export const WALL_MAX_PAYLOAD_BYTES = 64 * 1024;
export const SCREEN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const SCENE_MIN_SIZE = 100;
export const SCENE_MAX_SIZE = 20_000;
export const SCENE_MAX_COORDINATE = 9999;
/** Longer than any wave, hop or note, and than any moment. */
export const SCENE_MAX_REMAINING_MS = 60_000;
export const SCENE_MAX_ELAPSED_MS = 10 * 60_000;
export const SCENE_MAX_NOTES = 10;
export const SCENE_MAX_VERSION = 1000;

// Moments kept for the replay: what the screens report having played.
/** Per guestbook, in any 24 hours: far more than a wedding day plays. */
export const MAX_RECORDED_MOMENTS = 500;
/** Two screens play the same thing at the same time: reports from different ones this close are one. */
export const SAME_MOMENT_MS = 5 * Time.SECOND_MS;
/** The owner's reset asked for again within this long, with nothing played since, is the same one. */
export const REPEATED_RESET_MS = Time.HOUR_MS;
/** A screen that was offline reports late; anything said to be older than this is not believed. */
export const MAX_PLAYED_AGO_MS = Time.DAY_MS;

/**
 * The first privacy policy that says a private note may be shown when the day is played back: only the notes of
 * guests who agreed to it, or to a later one, ever are. It is not the version in force, which later policies move on.
 */
export const REPLAY_NOTES_CONSENT_VERSION = "2026-12-28";

/** Join token and wall key: 24 random bytes as 48 hex chars (hex, because the column collation ignores case). */
export const SECRET_BYTES = 24;
export const SECRET_PATTERN = /^[a-f0-9]{48}$/;

export const GUEST_TOKEN_HEADER = "x-guest-token";
export const WALL_KEY_HEADER = "x-wall-key";
export const UNLOCK_HEADER = "x-guestbook-unlock";

/** Avatar part ids (allow-list). Keep in sync with fndom's sprite assets and docs/guestbook-protocol.md. */
export const AVATAR_PARTS = {
  hair: ["short", "long", "bob", "bun", "ponytail", "curly", "spiky", "bald"],
  top: ["tshirt", "shirt", "suit", "dress", "hoodie"],
  bottom: ["trousers", "shorts", "skirt"],
  accessory: ["none", "glasses", "cap", "flower", "bowtie"],
} as const;
export const AVATAR_COLOURS = ["skinColor", "hairColor", "topColor", "bottomColor"] as const;
export const COLOUR_PATTERN = /^#[0-9a-fA-F]{6}$/;

/** Everything under /guestbook, the owner's /guestbook/admin included: its own limiters and body cap. */
export const isGuestbookPath = (path: string): boolean => /^\/guestbook(\/|$)/i.test(path);
