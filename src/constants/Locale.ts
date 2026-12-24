import { Time } from "./Time.js";

/** IANA timezone for user-facing dates (Singapore dates in reports, emails). */
export const APP_TIMEZONE = "Asia/Singapore";

/** ISO 4217 currency assumed when a transaction doesn't state one. Amounts are never converted. */
export const DEFAULT_CURRENCY = "SGD";

/** Singapore is UTC+8 all year (no DST): a Singapore day starts at `floor((ms + offset) / DAY) * DAY - offset`. */
export const SINGAPORE_UTC_OFFSET_MS = 8 * Time.HOUR_MS;
