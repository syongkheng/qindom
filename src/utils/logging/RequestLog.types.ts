// Structured view of one rendered request-log entry (see TraceRender.ts
// renderTrace() for the text format and RequestLogParser.ts for the parsing).

export interface RequestLogEventDto {
  /** Pipeline stage — from the log's stage markers, or inferred for older entries */
  stage: "middleware" | "controller" | "service";
  /** VALIDATION, AUTH, SQL, SERVICE, ERROR, WARN… */
  type: string;
  message: string;
  isError: boolean;
  /** Child/detail lines in order, e.g. "tb_aa_auth_user.findOne() - 1ms" */
  lines: string[];
  durationMs: number | null;
  /** Trimmed stack frames — only on unhandled exceptions */
  stack: string[];
}

export interface RequestLogEntryDto {
  requestId: string | null;
  timestamp: string;
  method: string;
  path: string;
  ip: string | null;
  /** Raw JSON text as logged (already redacted) */
  payload: string | null;
  events: RequestLogEventDto[];
  statusCode: number | null;
  /** Standard reason phrase, e.g. "Unauthorized" */
  statusText: string | null;
  /** Raw JSON text as logged — success bodies may be summarised/truncated */
  response: string | null;
  durationMs: number | null;
}

export interface RequestLogMatchDto {
  raw: string;
  timestamp: string;
  method: string;
  path: string;
  statusCode: number | null;
  requestId: string | null;
  /** null if the entry couldn't be parsed — the page falls back to `raw` */
  entry: RequestLogEntryDto | null;
}

export interface RecentRequestLogDto {
  requestId: string | null;
  timestamp: string;
  method: string;
  path: string;
  statusCode: number | null;
}

export type RequestLogStatusFilter = "all" | "4xx" | "5xx" | "errors";

export interface RequestLogListQuery {
  status?: RequestLogStatusFilter;
  /** One retained day, "YYYY-MM-DD" (APP_TIMEZONE) */
  date?: string;
  method?: string;
  pathContains?: string;
  limit?: number;
  /** `nextCursor` from the previous page */
  before?: string;
}

export interface RequestLogListDto {
  items: RecentRequestLogDto[];
  /** null on the last page */
  nextCursor: string | null;
  /** How many days logs are kept (older ones are deleted) */
  retentionDays: number;
}

export interface RequestLogDaySummaryDto {
  date: string;
  total: number;
  clientErrors: number;
  serverErrors: number;
}
