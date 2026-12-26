// The request log the OWNER searches at /auth/admin/request-logs (RequestLogStore writes and reads it).

/** One finished request. Never bodies, query strings or headers. */
export interface RequestLogRecord {
  /** When the response finished (ms epoch). */
  t: number;
  /** The `X-Request-Id`. */
  id: string;
  method: string;
  /** Sanitised, without the query string. */
  path: string;
  status: number;
  errorCode: string | null;
  ms: number;
  ip: string;
  userId?: number;
  /** 4xx: the error message; 500: the stack. Sanitised and capped. */
  error?: string;
}

export const RequestLogStatus = {
  /** 4xx and 5xx. */
  ERRORS: "errors",
  CLIENT_ERROR: "4xx",
  SERVER_ERROR: "5xx",
  ALL: "all",
} as const;
export type RequestLogStatus = (typeof RequestLogStatus)[keyof typeof RequestLogStatus];

export interface RequestLogQuery {
  /** Case-insensitive, over id, path, errorCode, error and ip. */
  q?: string;
  /** Case-insensitive part of the path. */
  path?: string;
  method?: string;
  status: RequestLogStatus;
  /** "YYYY-MM-DD" (APP_TIMEZONE); absent = every day kept. */
  date?: string;
  /** `nextCursor` of the previous page. */
  cursor?: RequestLogCursor;
  limit: number;
}

/** A line's place in the log: entries older than it come next. Lines are only ever appended. */
export interface RequestLogCursor {
  date: string;
  line: number;
}

export interface RequestLogPageDto {
  /** Newest first. */
  items: RequestLogRecord[];
  nextCursor: string | null;
}

export interface RequestLogDayDto {
  date: string;
  total: number;
  clientErrors: number;
  serverErrors: number;
}

export interface RequestLogSummaryDto {
  /** Newest first; only days with a log file. */
  days: RequestLogDayDto[];
}
