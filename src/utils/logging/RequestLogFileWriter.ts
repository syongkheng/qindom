import fs from "fs";
import path from "path";
import { IS_PRD } from "../../config/env.js";
import { RequestTrace } from "./Trace.types.js";
import { logDate } from "./LogTime.js";
import { logger } from "./Logger.js";

// qindom writes its own copy of every rendered request tree, independent of PM2's stdout capture,
// so log search works the same in dev (`tsx watch`) and prod (PM2). One pair of files per day
// (APP_TIMEZONE), deleted after LOG_RETENTION_DAYS by LogRetention.ts:
//   qindom-request-tree.YYYY-MM-DD.log     the tree text (format read by RequestLogParser.ts)
//   qindom-request-index.YYYY-MM-DD.jsonl  one line per request, for listing/filtering without parsing trees
// Everything written here was sanitised when it entered the trace.

export const REQUEST_LOG_DIR = IS_PRD ? "/home/ubuntu/.pm2/logs" : path.join(process.cwd(), "logs");
export const TREE_FILE_PREFIX = "qindom-request-tree.";
export const INDEX_FILE_PREFIX = "qindom-request-index.";
export const LOG_RETENTION_DAYS = 7;

const MB = 1024 * 1024;
/** Disk guard: past this a day's tree file stops growing (index lines continue). */
export const MAX_TREE_FILE_BYTES = 200 * MB;
const LOG_TAG = "RequestLogFileWriter";

/** One index line. Short keys keep a week of index small. */
export interface RequestLogIndexLine {
  /** ms epoch of the request start */
  t: number;
  id: string;
  m: string;
  /** sanitised path */
  p: string;
  /** status code (0 when unknown) */
  s: number;
  /** duration ms */
  d: number;
}

export const treeFileFor = (date: string, dir = REQUEST_LOG_DIR) => path.join(dir, `${TREE_FILE_PREFIX}${date}.log`);
export const indexFileFor = (date: string, dir = REQUEST_LOG_DIR) =>
  path.join(dir, `${INDEX_FILE_PREFIX}${date}.jsonl`);

let cappedDate: string | null = null;

function treeHasRoom(file: string, date: string): boolean {
  if (cappedDate === date) return false;
  try {
    if (fs.statSync(file).size < MAX_TREE_FILE_BYTES) return true;
  } catch {
    return true; // not created yet
  }
  cappedDate = date;
  logger.warn(
    LOG_TAG,
    `Request-log file for ${date} reached ${MAX_TREE_FILE_BYTES / MB} MB; trees are no longer written today (index continues)`,
  );
  return false;
}

/** Appends the rendered tree and its index line. Best-effort: never affects the request/response cycle. */
export function writeTraceToFile(trace: RequestTrace, text: string, duration: number, dir = REQUEST_LOG_DIR): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const date = logDate(trace.startTime);
    const treeFile = treeFileFor(date, dir);
    if (treeHasRoom(treeFile, date)) fs.appendFileSync(treeFile, text + "\n");

    const index: RequestLogIndexLine = {
      t: trace.startTime,
      id: trace.requestId,
      m: trace.method,
      p: trace.path,
      s: trace.statusCode ?? 0,
      d: duration,
    };
    fs.appendFileSync(indexFileFor(date, dir), JSON.stringify(index) + "\n");
  } catch (err) {
    logger.warn(LOG_TAG, `Request log not written: ${err instanceof Error ? err.message : String(err)}`);
  }
}
