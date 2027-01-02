// The request log the OWNER searches at /auth/admin/request-logs (RequestLogStore writes and reads it).

/** Sent on every response and readable by the sites (CORS), so a user can quote it and it can be searched. */
export const REQUEST_ID_HEADER = "X-Request-Id";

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
  /** Which site or caller sent it (`requestSource`); absent on lines written before it was recorded. */
  source?: string;
  /** External id. Lines written before it carried a number, which is dropped on reading. */
  userId?: string;
  /** 4xx: the error message; 5xx: the stack and its causes. Sanitised and capped. */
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
  /** Case-insensitive, over id, path, source, errorCode, error, ip and userId. */
  q?: string;
  /** Case-insensitive part of the path. */
  path?: string;
  method?: string;
  /** Case-insensitive, the whole source label. */
  source?: string;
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
