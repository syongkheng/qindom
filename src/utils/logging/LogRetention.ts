import fs from "fs";
import path from "path";
import { Time } from "../../constants/Time.js";
import { INDEX_FILE_PREFIX, LOG_RETENTION_DAYS, REQUEST_LOG_DIR, TREE_FILE_PREFIX } from "./RequestLogFileWriter.js";
import { logDate } from "./LogTime.js";
import { logger } from "./Logger.js";

// Request logs are kept for LOG_RETENTION_DAYS days (today + the 6 before) and then deleted; there
// is no archive. Only files in the daily format are touched, never anything else in the directory.

const LOG_TAG = "LogRetention";
const PRUNE_INTERVAL_MS = Time.HOUR_MS;
const DAILY_FILE = new RegExp(
  `^(?:${TREE_FILE_PREFIX.replace(/\./g, "\\.")}|${INDEX_FILE_PREFIX.replace(/\./g, "\\.")})(\\d{4}-\\d{2}-\\d{2})\\.(?:log|jsonl)$`,
);

/** The oldest day still kept, e.g. "2026-11-25" on 2026-12-01. */
export function oldestKeptDate(now: number = Date.now()): string {
  return logDate(now - (LOG_RETENTION_DAYS - 1) * Time.DAY_MS);
}

/** The retained days, newest first. */
export function retainedDates(now: number = Date.now()): string[] {
  return Array.from({ length: LOG_RETENTION_DAYS }, (_, i) => logDate(now - i * Time.DAY_MS));
}

/** Deletes daily log files older than the retention window. Returns the deleted file names. */
export function pruneOldLogs(now: number = Date.now(), dir: string = REQUEST_LOG_DIR): string[] {
  const oldest = oldestKeptDate(now);
  const deleted: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return deleted; // no log directory yet
  }
  for (const name of names) {
    const match = name.match(DAILY_FILE);
    if (!match || match[1] >= oldest) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
      deleted.push(name);
    } catch (err) {
      logger.warn(LOG_TAG, `Could not delete ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (deleted.length) logger.info(LOG_TAG, `Deleted ${deleted.length} expired request-log file(s)`);
  return deleted;
}

/** Prunes now and then hourly. The timer is unref'd so it never keeps the process (or a test) alive. */
export function startLogRetention(): void {
  pruneOldLogs();
  setInterval(() => pruneOldLogs(), PRUNE_INTERVAL_MS).unref();
}
