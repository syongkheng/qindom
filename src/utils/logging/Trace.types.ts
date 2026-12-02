/** Where in the request pipeline an event was recorded. */
export type LogStage = "middleware" | "controller" | "service";

export type LogEventType =
  "HTTP" | "AUTH" | "SQL" | "SERVICE" | "CACHE" | "QUEUE" | "TELEGRAM" | "SYSTEM" | "ERROR" | "WARN" | "VALIDATION";

/**
 * One request's log tree, built by `trace` (Trace.ts) and written once the response finishes.
 * Every string in it was sanitised when it was recorded (LogSanitizer.ts), never later.
 */
export interface RequestTrace {
  requestId: string;
  /** "middleware" until the route's middlewares pass (`trace.enterController()` in app.ts). */
  stage: LogStage;
  startTime: number;
  protocol?: string;
  httpVersion?: string;
  method: string;
  /** Sanitised path + query. */
  path: string;
  ip: string;
  events: TraceEvent[];
  /** Sanitised request body (POST) or query (GET). */
  payload?: unknown;
  /** Sanitised response body (success bodies summarised). */
  response?: unknown;
  statusCode?: number;
  /** Set by routes whose response is itself log data (the Log Searcher), so logs aren't re-logged. */
  omitResponseBody?: boolean;
}

export interface TraceEvent {
  /** Category, shown as the event's label. */
  type: LogEventType;
  message: string;
  /** Outcome line, e.g. "cache hit", "3 task(s)". */
  detail?: string;
  /** Child lines in order (SQL timings, validation checks). */
  children: string[];
  durationMs?: number;
  timestamp: number;
  level?: "DEBUG" | "INFO" | "WARN" | "ERROR";
  success?: boolean;
  /** Trimmed stack frames (exceptions only). Never sent to Telegram. */
  stack?: string[];
  stage?: LogStage;
}
