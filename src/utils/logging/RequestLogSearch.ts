import fs from "fs";
import {
  indexFileFor,
  LOG_RETENTION_DAYS,
  REQUEST_LOG_DIR,
  RequestLogIndexLine,
  treeFileFor,
} from "./RequestLogFileWriter.js";
import {
  RecentRequestLogDto,
  RequestLogDaySummaryDto,
  RequestLogListDto,
  RequestLogListQuery,
  RequestLogMatchDto,
} from "./RequestLog.types.js";
import { parseRequestLogEntry } from "./RequestLogParser.js";
import { retainedDates } from "./LogRetention.js";
import { logTimestamp } from "./LogTime.js";

// Reads qindom's own daily request-log files (RequestLogFileWriter.ts), never PM2's stdout capture.
// Listing and filtering use the small index files; a tree is only read to open one request.

const HEADER_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\] (\S+) (\S+) (.+)$/;
const REQUEST_ID_LINE_RE = /^│ RequestId : (.+)$/;
const RESPONSE_LINE_RE = /^└─ RESPONSE (\d+)/;

const MAX_MATCHES = 20;
export const MAX_LIST_LIMIT = 100;
const MIN_CLIENT_ERROR = 400;
const MIN_SERVER_ERROR = 500;
const MAX_STATUS = 600;

function readIndex(date: string, dir: string): RequestLogIndexLine[] {
  let content: string;
  try {
    content = fs.readFileSync(indexFileFor(date, dir), "utf-8");
  } catch {
    return [];
  }
  const lines: RequestLogIndexLine[] = [];
  for (const raw of content.split("\n")) {
    if (!raw) continue;
    try {
      lines.push(JSON.parse(raw) as RequestLogIndexLine);
    } catch {
      // A torn last line (crash mid-write) is skipped
    }
  }
  return lines;
}

function toRecent(line: RequestLogIndexLine): RecentRequestLogDto {
  return {
    requestId: line.id,
    timestamp: logTimestamp(line.t),
    method: line.m,
    path: line.p,
    statusCode: line.s || null,
  };
}

function parseMatch(lines: string[], headerIndex: number, endIndex: number): RequestLogMatchDto {
  const headerLine = lines[headerIndex];
  const headerMatch = headerLine.match(HEADER_RE);

  let statusCode: number | null = null;
  let requestId: string | null = null;
  for (let i = headerIndex; i < endIndex; i++) {
    const idMatch = lines[i].match(REQUEST_ID_LINE_RE);
    if (idMatch) requestId = idMatch[1].trim();
    const respMatch = lines[i].match(RESPONSE_LINE_RE);
    if (respMatch) {
      statusCode = Number(respMatch[1]);
      break;
    }
  }

  const raw = lines.slice(headerIndex, endIndex).join("\n").trimEnd();
  let entry: RequestLogMatchDto["entry"] = null;
  try {
    entry = parseRequestLogEntry(raw);
  } catch {
    // Unparseable — the page falls back to raw
  }

  return {
    raw,
    timestamp: headerLine.slice(1, headerLine.indexOf("]")),
    method: headerMatch?.[2] ?? "",
    path: headerMatch?.[3] ?? "",
    statusCode,
    requestId,
    entry,
  };
}

function findInTree(filePath: string, requestId: string, remaining: number): RequestLogMatchDto[] {
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf-8");
  } catch {
    return [];
  }
  const lines = content.split("\n");

  const matches: RequestLogMatchDto[] = [];
  // Newest occurrence first within the file.
  for (let i = lines.length - 1; i >= 0 && matches.length < remaining; i--) {
    const idMatch = lines[i].match(REQUEST_ID_LINE_RE);
    if (!idMatch || idMatch[1] !== requestId) continue;

    const headerIndex = i - 1;
    if (headerIndex < 0 || !HEADER_RE.test(lines[headerIndex])) continue;

    let endIndex = lines.length;
    for (let j = headerIndex + 1; j < lines.length; j++) {
      if (HEADER_RE.test(lines[j])) {
        endIndex = j;
        break;
      }
    }
    matches.push(parseMatch(lines, headerIndex, endIndex));
  }
  return matches;
}

function matchesStatus(status: number, filter: RequestLogListQuery["status"]): boolean {
  switch (filter) {
    case "4xx":
      return status >= MIN_CLIENT_ERROR && status < MIN_SERVER_ERROR;
    case "5xx":
      return status >= MIN_SERVER_ERROR && status < MAX_STATUS;
    case "errors":
      return status >= MIN_CLIENT_ERROR;
    default:
      return true;
  }
}

/** Cursor = "<date>:<index line number>": continue with the lines before it on that day, then older days. */
function parseCursor(cursor: string | undefined): { date: string; line: number } | null {
  const match = cursor?.match(/^(\d{4}-\d{2}-\d{2}):(\d+)$/);
  return match ? { date: match[1], line: Number(match[2]) } : null;
}

/** Search over one log directory (tests pass a tmp dir and a fixed clock). */
export class RequestLogStore {
  constructor(
    private readonly dir: string = REQUEST_LOG_DIR,
    private readonly now: () => number = Date.now,
  ) {}

  /** Every entry with this request id (normally one), newest first. */
  find(requestId: string): RequestLogMatchDto[] {
    const dates = retainedDates(this.now());
    // The index says which day(s) to open; fall back to every retained day if it doesn't know the id.
    const indexed = dates.filter((date) => readIndex(date, this.dir).some((line) => line.id === requestId));
    const matches: RequestLogMatchDto[] = [];
    for (const date of indexed.length ? indexed : dates) {
      if (matches.length >= MAX_MATCHES) break;
      matches.push(...findInTree(treeFileFor(date, this.dir), requestId, MAX_MATCHES - matches.length));
    }
    return matches;
  }

  /** Newest requests overall (dashboard widget, Log Searcher start page). */
  recent(limit: number): RecentRequestLogDto[] {
    return this.list({ status: "all", limit: Math.min(limit, MAX_MATCHES) }).items;
  }

  /** Filtered, newest first, `limit` per page; `nextCursor` continues the list. */
  list(query: RequestLogListQuery): RequestLogListDto {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), MAX_LIST_LIMIT);
    const cursor = parseCursor(query.before);
    const pathFilter = query.pathContains?.toLowerCase();
    const items: RecentRequestLogDto[] = [];
    let nextCursor: string | null = null;

    const dates = retainedDates(this.now()).filter(
      (date) => (!query.date || date === query.date) && (!cursor || date <= cursor.date),
    );

    outer: for (const date of dates) {
      const lines = readIndex(date, this.dir);
      const start = cursor && date === cursor.date ? Math.min(cursor.line, lines.length) : lines.length;
      for (let i = start - 1; i >= 0; i--) {
        const line = lines[i];
        if (!matchesStatus(line.s, query.status)) continue;
        if (query.method && line.m !== query.method) continue;
        if (pathFilter && !line.p.toLowerCase().includes(pathFilter)) continue;
        if (items.length === limit) {
          nextCursor = `${date}:${i + 1}`;
          break outer;
        }
        items.push(toRecent(line));
      }
    }

    return { items, nextCursor, retentionDays: LOG_RETENTION_DAYS };
  }

  /** Request / 4xx / 5xx counts for each retained day, newest first. */
  summary(): RequestLogDaySummaryDto[] {
    return retainedDates(this.now()).map((date) => {
      const lines = readIndex(date, this.dir);
      return {
        date,
        total: lines.length,
        clientErrors: lines.filter((line) => matchesStatus(line.s, "4xx")).length,
        serverErrors: lines.filter((line) => matchesStatus(line.s, "5xx")).length,
      };
    });
  }
}

const shared = new RequestLogStore();

/** The app's log search (REQUEST_LOG_DIR, real clock). An object so tests can mock its methods. */
export const RequestLogSearch = {
  find: (requestId: string) => shared.find(requestId),
  recent: (limit: number) => shared.recent(limit),
  list: (query: RequestLogListQuery) => shared.list(query),
  summary: () => shared.summary(),
};
