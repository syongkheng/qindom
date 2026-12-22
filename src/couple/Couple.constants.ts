import { Time } from "../constants/Time.js";
import { DietaryTag, ProductKey } from "./Couple.types.js";

// ── Tables ──────────────────────────────────────────────────────────────────
export const COUPLE_WEDDING_TABLE = "tb_couple_wedding";
export const COUPLE_TABLE_TABLE = "tb_couple_table";
export const COUPLE_GUEST_TABLE = "tb_couple_guest";
export const COUPLE_RSVP_SUBMISSION_TABLE = "tb_couple_rsvp_submission";
export const COUPLE_STATION_TABLE = "tb_couple_station";
export const COUPLE_ORDER_TABLE = "tb_couple_order";
export const COUPLE_INTEREST_TABLE = "tb_couple_interest";

/**
 * What a deleted person's text becomes (as handySG's `!deleted` password). No form accepts a value
 * starting with "!", so it can never be mistaken for, or collide with, real data.
 */
export const DELETED_MARK = "!deleted";

/** The `tb_analytics_system` key every couple site reports under (seeded by migration 20261221000100). */
export const COUPLE_ANALYTICS_SYSTEM = "couple-site";
/** Event property that ties an analytics event to a wedding (`CoupleSiteDto.weddingId`). */
export const COUPLE_ANALYTICS_WEDDING_KEY = "weddingId";

// ── Caps (server-enforced; the frontend mirrors them in limits.ts) ──────────
export const MAX_GUESTS_PER_WEDDING = 2000;
export const MAX_GUESTS_PER_IMPORT = 1000;
export const MAX_GUESTS_PER_BULK_DELETE = 1000;
export const MAX_TABLES_PER_WEDDING = 150;
export const MAX_STATIONS_PER_WEDDING = 20;
export const MAX_ORDERS_PER_WEDDING = 20;

// ── Field limits (column widths; keep in sync with the frontend limits.ts) ──
export const SLUG_MIN_LENGTH = 3;
export const SLUG_MAX_LENGTH = 40;
export const PARTNER_NAME_MAX_LENGTH = 100;
export const PARTNER_NAME_ZH_MAX_LENGTH = 50;
export const VENUE_NAME_MAX_LENGTH = 200;
export const VENUE_ADDRESS_MAX_LENGTH = 500;
export const VENUE_MAP_URL_MAX_LENGTH = 500;
export const BANQUET_NOTES_MAX_LENGTH = 1000;
export const THEME_ACCENT_MAX_LENGTH = 16;
export const GUEST_NAME_MAX_LENGTH = 255;
export const PARTY_NAME_MAX_LENGTH = 100;
export const MAX_PARTY_NAMES = 19;
export const EMAIL_MAX_LENGTH = 255;
export const GROUP_NAME_MAX_LENGTH = 50;
export const DIETARY_NOTES_MAX_LENGTH = 255;
export const CUSTOM_ANSWER_MAX_LENGTH = 500;
export const GUEST_MESSAGE_MAX_LENGTH = 1000;
export const CUSTOM_QUESTION_MAX_LENGTH = 200;
export const TABLE_LABEL_MAX_LENGTH = 20;
export const TABLE_NAME_MAX_LENGTH = 60;
export const STATION_NAME_MAX_LENGTH = 60;
export const ORDER_DOMAIN_MAX_LENGTH = 253;
export const ORDER_NOTE_MAX_LENGTH = 500;
export const SOURCE_TAG_MAX_LENGTH = 32;

export const MIN_SEATS = 1;
export const MAX_INVITED_SEATS = 20;
export const MAX_BABY_CHAIRS = 4;
export const MAX_PARTY_SIZE_SETTING = 10;
export const DEFAULT_MAX_PARTY_SIZE = 4;
export const MIN_TABLE_CAPACITY = 1;
export const MAX_TABLE_CAPACITY = 30;
export const DEFAULT_TABLE_CAPACITY = 10;
export const MAX_CANVAS_X = 2000;
export const MAX_CANVAS_Y = 1400;
/** `tb_couple_table.sort_order` is SMALLINT UNSIGNED. */
export const MAX_SORT_ORDER = 65535;
export const MAX_ANGBAO_CENTS = 99_999_999;
export const MAX_SITE_CONTENT_BYTES = 64 * 1024;
export const MAX_SCHEDULE_ITEMS = 20;
export const MAX_FAQ_ITEMS = 30;

export const INVITE_CODE_LENGTH = 8;
/** No 0/O/1/I: invite codes and payment references are read aloud and typed by hand. */
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const PAYMENT_REFERENCE_PREFIX = "TF-";
export const PAYMENT_REFERENCE_LENGTH = 6;
export const STATION_TOKEN_BYTES = 32;
export const STATION_TOKEN_HINT_LENGTH = 4;
/** `last_used_dt` is refreshed at most this often per station. */
export const STATION_LAST_USED_INTERVAL_MS = Time.MINUTE_MS;
export const CODE_GENERATION_ATTEMPTS = 10;

export const ANALYTICS_DEFAULT_DAYS = 30;
export const ANALYTICS_MAX_DAYS = 90;
export const ANALYTICS_REFERRER_LIMIT = 5;
export const DIRECT_REFERRER = "Direct";

// ── PDPA purge (G5) ─────────────────────────────────────────────────────────
/** Guest data is deleted this long after the wedding (≈ 6 months). */
export const PURGE_AFTER_EVENT_MS = 183 * Time.DAY_MS;
/** "Notify me" rows are deleted this long after the owner announced the product. */
export const INTEREST_RETENTION_AFTER_NOTIFIED_MS = 30 * Time.DAY_MS;

/** custom_domain orders run for a year unless the owner gives an explicit expiry. */
export const CUSTOM_DOMAIN_TERM_MS = 365 * Time.DAY_MS;

/**
 * Price stamped on each order, in cents (a record only: display prices come from the frontend
 * `pricing.ts`). Keep in sync with wedding-welfare `src/config/pricing.ts`.
 */
export const ORDER_PRICE_CENTS: Record<ProductKey, number> = {
  [ProductKey.BIG_DAY_PASS]: 3800,
  [ProductKey.GRAND_PASS]: 6800,
  [ProductKey.LUXURY_PASS]: 8800,
  [ProductKey.CUSTOM_DOMAIN]: 3000,
  [ProductKey.STATIONERY_PACK]: 1900,
};

/** Hosts under these never count as an external referrer. */
export const OWN_HOST_SUFFIXES = ["awense.com", "localhost"] as const;

/**
 * Subdomains a couple can't claim. Mirrors wedding-welfare `siteConfig.reservedSubdomains`: keep in sync.
 * The last row is the existing awense.com sites and tools.
 */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "www", "app", "api", "admin", "dashboard", "mail", "smtp", "static", "assets", "cdn", "auth", "login", "help",
  "support", "blog", "status", "demo", "demo-api", "twofold", "s", "site", "station", "pass", "rsvp", "wedding",
  "couple", "test", "dev", "staging",
  "fndom", "jessikheng", "dental-directory", "camera", "analytics",
]); // prettier-ignore

export const DIETARY_TAGS: readonly DietaryTag[] = Object.values(DietaryTag);
