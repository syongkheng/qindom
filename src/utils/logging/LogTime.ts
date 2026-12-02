import { APP_TIMEZONE } from "../../constants/Locale.js";

// Every log timestamp and every daily log file name use APP_TIMEZONE (Singapore), whatever the
// server's own TZ, so a tree's header always matches the day file it was written to.

const PARTS = new Intl.DateTimeFormat("en-CA", {
  timeZone: APP_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function parts(ms: number): Record<string, string> {
  return Object.fromEntries(PARTS.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
}

/** "2026-12-01" (APP_TIMEZONE). */
export function logDate(ms: number = Date.now()): string {
  const p = parts(ms);
  return `${p.year}-${p.month}-${p.day}`;
}

/** "2026-12-01 13:45:07.042" (APP_TIMEZONE), the format the request tree header has always used. */
export function logTimestamp(ms: number = Date.now()): string {
  const p = parts(ms);
  const millis = String(new Date(ms).getMilliseconds()).padStart(3, "0");
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}.${millis}`;
}
