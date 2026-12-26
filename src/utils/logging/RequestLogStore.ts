import { appendFile, mkdir, readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { APP_ENV, IS_PRD } from "../../config/env.js";
import { Time } from "../../constants/Time.js";
import { toMessage } from "../ErrorUtilities.js";
import { logTimestamp } from "./LogTime.js";
import { logger } from "./Logger.js";
import { sanitizeText } from "./LogSanitizer.js";
import {
  RequestLogCursor,
  RequestLogDayDto,
  RequestLogPageDto,
  RequestLogQuery,
  RequestLogRecord,
  RequestLogStatus,
  RequestLogSummaryDto,
} from "./RequestLog.types.js";

// The searchable request log: one JSON line per request, one file per APP_TIMEZONE day, kept 7 days.
// PM2 runs a single process, so appends are serialised here and need no file lock.

const LOG_TAG = "RequestLogStore";
/** `.jsonl`, not `.log`, so pm2-logrotate leaves these files alone. */
const FILE_PATTERN = /^requests-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const PRD_DIR = "/home/ubuntu/.pm2/logs";
const DEV_DIR = "./logs";
export const RETENTION_DAYS = 7;
/** A day's file stops taking successful requests here… */
export const MAX_DAY_BYTES = 20 * 1024 * 1024;
/** …and errors, which are what gets searched for, a quarter later. */
const ERROR_HEADROOM = 1.25;
const MAX_ERROR_LENGTH = 4000;
const MAX_PATH_LENGTH = 500;
const MIN_CLIENT_ERROR = 400;
const MIN_SERVER_ERROR = 500;
/** A search gives other requests a turn after this many lines. */
const LINES_PER_TURN = 2000;
/** Query strings inside an error message (a failed fetch names its URL). */
const URL_QUERY = /(https?:\/\/[^\s?"'<>]*)\?[^\s"'<>]*/gi;

/** Where the files go: nowhere outside dev and prd, so tests never write unless they give a `dir`. */
function defaultDir(): string | null {
  if (IS_PRD) return PRD_DIR;
  return APP_ENV.startsWith("dev") ? DEV_DIR : null;
}

/** "YYYY-MM-DD" in APP_TIMEZONE. */
export const logDay = (ms: number): string => logTimestamp(ms).slice(0, 10);

const fileName = (date: string) => `requests-${date}.jsonl`;

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

/** An error message or stack made safe to keep: secrets and personal data masked, query strings dropped. */
export function sanitizeError(error: string): string {
  return sanitizeText(error.replace(URL_QUERY, "$1")).slice(0, MAX_ERROR_LENGTH);
}

function parseLine(line: string): RequestLogRecord | null {
  if (!line) return null;
  try {
    return JSON.parse(line) as RequestLogRecord;
  } catch {
    return null; // a line cut short (disk full, or still being written)
  }
}

const STATUS_MATCHES: Record<RequestLogStatus, (status: number) => boolean> = {
  [RequestLogStatus.ERRORS]: (status) => status >= MIN_CLIENT_ERROR,
  [RequestLogStatus.CLIENT_ERROR]: (status) => status >= MIN_CLIENT_ERROR && status < MIN_SERVER_ERROR,
  [RequestLogStatus.SERVER_ERROR]: (status) => status >= MIN_SERVER_ERROR,
  [RequestLogStatus.ALL]: () => true,
};

function matches(record: RequestLogRecord, query: RequestLogQuery): boolean {
  if (!STATUS_MATCHES[query.status](record.status)) return false;
  if (query.method && record.method !== query.method) return false;
  if (query.path && !record.path.toLowerCase().includes(query.path.toLowerCase())) return false;
  if (!query.q) return true;
  const needle = query.q.toLowerCase();
  return [record.id, record.path, record.errorCode, record.error, record.ip].some((value) =>
    value?.toLowerCase().includes(needle),
  );
}

export const formatCursor = ({ date, line }: RequestLogCursor) => `${date}:${line}`;

export interface RequestLogStoreOptions {
  /** `null` keeps nothing. */
  dir?: string | null;
  maxDayBytes?: number;
  now?: () => number;
}

export class RequestLogStore {
  private readonly dir: string | null;
  private readonly maxDayBytes: number;
  private readonly now: () => number;
  private writes: Promise<void> = Promise.resolve();
  /** The day being written to and its file's size. */
  private day = { date: "", bytes: 0, full: false };
  /** Day counts, reused while the file hasn't grown. */
  private readonly counts = new Map<string, { bytes: number; counts: RequestLogDayDto }>();

  constructor({ dir = defaultDir(), maxDayBytes = MAX_DAY_BYTES, now = Date.now }: RequestLogStoreOptions = {}) {
    this.dir = dir;
    this.maxDayBytes = maxDayBytes;
    this.now = now;
  }

  /** Writes one record, sanitising its error text. Rejects if the file can't be written. */
  append(record: RequestLogRecord): Promise<void> {
    if (!this.dir) return Promise.resolve();
    const written = this.writes.then(() => this.write(this.dir!, record));
    this.writes = written.catch(() => {}); // the caller gets the failure; the next write still runs
    return written;
  }

  private async write(dir: string, record: RequestLogRecord): Promise<void> {
    const date = logDay(record.t);
    if (date !== this.day.date) await this.startDay(dir, date);

    const safe: RequestLogRecord = { ...record, path: record.path.slice(0, MAX_PATH_LENGTH) };
    if (record.error) safe.error = sanitizeError(record.error);
    const line = `${JSON.stringify(safe)}\n`;
    const bytes = Buffer.byteLength(line);
    const cap = record.status >= MIN_CLIENT_ERROR ? this.maxDayBytes * ERROR_HEADROOM : this.maxDayBytes;
    if (this.day.bytes + bytes > cap) {
      if (!this.day.full) logger.warn(LOG_TAG, `Request log for ${date} is full; dropping the rest of the day's lines`);
      this.day.full = true;
      return;
    }
    await appendFile(join(dir, fileName(date)), line);
    this.day.bytes += bytes;
  }

  private async startDay(dir: string, date: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    let bytes = 0;
    try {
      bytes = (await stat(join(dir, fileName(date)))).size;
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    this.day = { date, bytes, full: false };
    await this.prune(dir).catch((err) => logger.error(LOG_TAG, `Failed to prune request logs: ${toMessage(err)}`));
  }

  private async prune(dir: string): Promise<void> {
    const oldest = this.oldestKeptDay();
    for (const name of await readdir(dir)) {
      const date = FILE_PATTERN.exec(name)?.[1];
      if (date && date < oldest) await unlink(join(dir, name));
    }
  }

  private oldestKeptDay(): string {
    return logDay(this.now() - (RETENTION_DAYS - 1) * Time.DAY_MS);
  }

  /** The days still kept that have a file, newest first. */
  private async days(): Promise<string[]> {
    if (!this.dir) return [];
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      if (isMissing(err)) return [];
      throw err;
    }
    const oldest = this.oldestKeptDay();
    return names
      .map((name) => FILE_PATTERN.exec(name)?.[1])
      .filter((date): date is string => !!date && date >= oldest)
      .sort()
      .reverse();
  }

  private async readLines(date: string): Promise<string[]> {
    try {
      return (await readFile(join(this.dir!, fileName(date)), "utf8")).split("\n");
    } catch (err) {
      if (isMissing(err)) return []; // pruned since it was listed
      throw err;
    }
  }

  /** Matching records, newest first, one page at a time. */
  async search(query: RequestLogQuery): Promise<RequestLogPageDto> {
    const { cursor, limit } = query;
    const days = (await this.days()).filter(
      (date) => (!query.date || date === query.date) && (!cursor || date <= cursor.date),
    );
    const items: RequestLogRecord[] = [];
    let last: RequestLogCursor | null = null;
    let seen = 0;

    for (const date of days) {
      const lines = await this.readLines(date);
      const end = cursor?.date === date ? Math.min(cursor.line, lines.length) : lines.length;
      for (let line = end - 1; line >= 0; line--) {
        if (++seen % LINES_PER_TURN === 0) await yieldToEventLoop();
        const record = parseLine(lines[line]);
        if (!record || !matches(record, query)) continue;
        // one match past the page: there is a next one
        if (items.length === limit) return { items, nextCursor: formatCursor(last!) };
        items.push(record);
        last = { date, line };
      }
    }
    return { items, nextCursor: null };
  }

  /** Requests and errors per kept day. */
  async summary(): Promise<RequestLogSummaryDto> {
    const days: RequestLogDayDto[] = [];
    for (const date of await this.days()) days.push(await this.countDay(date));
    for (const date of this.counts.keys()) if (!days.some((d) => d.date === date)) this.counts.delete(date);
    return { days };
  }

  private async countDay(date: string): Promise<RequestLogDayDto> {
    let bytes = 0;
    try {
      bytes = (await stat(join(this.dir!, fileName(date)))).size;
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    const cached = this.counts.get(date);
    if (cached?.bytes === bytes) return cached.counts;

    const counts = { date, total: 0, clientErrors: 0, serverErrors: 0 };
    let seen = 0;
    for (const line of await this.readLines(date)) {
      if (++seen % LINES_PER_TURN === 0) await yieldToEventLoop();
      const record = parseLine(line);
      if (!record) continue;
      counts.total++;
      if (record.status >= MIN_SERVER_ERROR) counts.serverErrors++;
      else if (record.status >= MIN_CLIENT_ERROR) counts.clientErrors++;
    }
    this.counts.set(date, { bytes, counts });
    return counts;
  }
}

/** The store the app writes to and the admin routes read. */
export const requestLogStore = new RequestLogStore();
