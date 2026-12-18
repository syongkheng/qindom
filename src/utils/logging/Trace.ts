import { AsyncLocalStorage } from "node:async_hooks";
import { LogEventType, LogStage, RequestTrace, TraceEvent } from "./Trace.types.js";
import { sanitizePath, sanitizeStrings, sanitizeText, sanitizeValue } from "./LogSanitizer.js";
import { MIN_WARNING_STATUS, renderAccessLine, renderCompact, renderTrace, TelegramLogMessage } from "./TraceRender.js";
import { writeTraceToFile } from "./RequestLogFileWriter.js";
import { IS_PRD } from "../../config/env.js";

// One request = one trace, from RestRequestLogger to the response's `finish`. The active trace
// lives in AsyncLocalStorage, so services and KnexSqlUtilities record into it without a
// `logContext` parameter; outside a request (boot, bot polling, WebSockets) every call is a
// no-op and step callbacks simply run.
//
//   await trace.step("SERVICE", "List layouts", async (step) => {
//     const rows = await this.db.find(...);   // SQL timing lines attach to this step
//     step.done(`${rows.length} task(s)`);
//     return rows.map(toLayoutDto);
//   });
//
// Every string is sanitised (LogSanitizer.ts) as it is recorded, so the trace never holds a raw value.

export type TelegramLogSender = (message: TelegramLogMessage, chatId: number) => void;

export interface Step {
  /** A child line under this step (validation checks, sub-results). */
  line(text: string): void;
  /** The step's outcome line, e.g. "cache hit", "3 task(s)". */
  done(detail?: string): void;
  /** Marks the step as failed with an outcome line (no throw needed). */
  fail(detail?: string): void;
}

interface Scope {
  trace: RequestTrace;
  /** The innermost open step: where `line()` and SQL timings go. */
  step?: TraceEvent;
  /** Forces the stage of events recorded in this scope (router-level middlewares). */
  stage?: LogStage;
}

const store = new AsyncLocalStorage<Scope>();

const NOOP_STEP: Step = { line() {}, done() {}, fail() {} };

// Event types that originate in the service layer once the controller is running
const SERVICE_TYPES = new Set<LogEventType>(["AUTH", "SERVICE", "SQL", "CACHE", "QUEUE", "TELEGRAM", "SYSTEM", "HTTP"]);

const MAX_STACK_FRAMES = 12;
const MAX_FOREIGN_FRAMES = 3;
const MAX_CAUSE_DEPTH = 3;
const MAX_CAUSE_MESSAGE_CHARS = 200;
const PROJECT_ROOT = process.cwd();

let logSender: TelegramLogSender | null = null;

function stageFor(scope: Scope, type: LogEventType): LogStage {
  if (scope.stage) return scope.stage;
  if (scope.trace.stage === "middleware") return "middleware";
  return SERVICE_TYPES.has(type) ? "service" : "controller";
}

function record(
  scope: Scope,
  event: Omit<TraceEvent, "timestamp" | "children" | "stage"> & { children?: string[] },
): TraceEvent {
  const recorded: TraceEvent = {
    ...event,
    message: sanitizeText(event.message),
    detail: event.detail === undefined ? undefined : sanitizeText(event.detail),
    children: (event.children ?? []).map(sanitizeText),
    timestamp: Date.now(),
    stage: stageFor(scope, event.type),
  };
  scope.trace.events.push(recorded);
  return recorded;
}

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  !!value && typeof (value as { then?: unknown }).then === "function";

/** "at fn (file:///…/qindom/src/x.ts:12:3)" → "at fn (src/x.ts:12:3)": all project frames, a few others. */
export function stackFrames(err: unknown): string[] | undefined {
  const stack = err instanceof Error ? err.stack : undefined;
  if (!stack) return undefined;
  let foreign = 0;
  const frames = stack
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at ") && !line.includes("node:internal"))
    .map((line) =>
      line
        .replace(/file:\/\//g, "")
        .split(`${PROJECT_ROOT}/`)
        .join(""),
    )
    .filter((line) => {
      if (line.includes("src/") && !line.includes("node_modules")) return true;
      return ++foreign <= MAX_FOREIGN_FRAMES;
    })
    .slice(0, MAX_STACK_FRAMES)
    .map(sanitizeText);
  return frames.length ? frames : undefined;
}

/** The first project frame: where a typed exception was thrown. */
function throwSite(err: unknown): string | undefined {
  return stackFrames(err)?.find((frame) => frame.includes("src/") && !frame.includes("node_modules"));
}

/** " (cause: Error ER_DUP_ENTRY: Duplicate entry '[Redacted]' …)" for wrapped errors, else "". */
function describeCause(err: unknown): string {
  const parts: string[] = [];
  let cause = (err as { cause?: unknown } | null)?.cause;
  for (let depth = 0; cause !== undefined && cause !== null && depth < MAX_CAUSE_DEPTH; depth++) {
    if (!(cause instanceof Error)) {
      parts.push(String(cause).slice(0, MAX_CAUSE_MESSAGE_CHARS));
      break;
    }
    const { code, sqlMessage } = cause as { code?: unknown; sqlMessage?: unknown };
    // The driver's own message, not knex's (which starts with the SQL text)
    const message = (typeof sqlMessage === "string" ? sqlMessage : cause.message).slice(0, MAX_CAUSE_MESSAGE_CHARS);
    parts.push(`${cause.name}${typeof code === "string" ? ` ${code}` : ""}${message ? `: ${message}` : ""}`);
    cause = (cause as { cause?: unknown }).cause;
  }
  return parts.length ? ` (cause: ${parts.join(" ← ")})` : "";
}

/** Error bodies' `data.message` is server-authored text (not a user's message): keep it readable. */
function sanitizeResponse(statusCode: number, body: unknown): unknown {
  const sanitized = sanitizeValue(body);
  if (statusCode < MIN_WARNING_STATUS) return sanitized;
  const data = (body as { data?: { message?: unknown } } | null)?.data;
  if (data && typeof data === "object" && typeof data.message === "string") {
    (sanitized as { data: { message: string } }).data.message = sanitizeText(data.message);
  }
  return sanitized;
}

export interface TraceInit {
  requestId: string;
  method: string;
  url: string;
  ip: string;
  httpVersion?: string;
  payload?: unknown;
}

export const trace = {
  /** Registered at boot by `TelegramLogSender.ts` (only when the bot token is set). */
  setLogSender(fn: TelegramLogSender | null): void {
    logSender = fn;
  },

  /** A new trace with the path and payload already sanitised: raw request values are never stored. */
  create(init: TraceInit): RequestTrace {
    return {
      requestId: init.requestId,
      stage: "middleware",
      startTime: Date.now(),
      method: init.method,
      httpVersion: init.httpVersion,
      path: sanitizePath(init.url),
      ip: init.ip,
      payload: sanitizeValue(init.payload),
      events: [],
    };
  },

  /** Runs `fn` with `t` as the active trace (also used to re-enter after stream callbacks lose it). */
  run<T>(t: RequestTrace, fn: () => T): T {
    return store.run({ trace: t }, fn);
  },

  /**
   * Runs `fn` inside `t` unless it is already the active trace. AsyncLocalStorage can be lost across
   * stream callbacks (e.g. body streams), so `route()` re-enters the request's trace with this.
   */
  within<T>(t: RequestTrace | undefined, fn: () => T): T {
    return t && store.getStore()?.trace !== t ? trace.run(t, fn) : fn();
  },

  /** Runs `fn` with no active trace (work after the response, e.g. the flush's own lookups). */
  outside<T>(fn: () => T): T {
    return store.exit(fn);
  },

  /** The active trace, if any. */
  current(): RequestTrace | undefined {
    return store.getStore()?.trace;
  },

  /** Called once the route's middlewares pass (app.ts): later events belong to controller/service. */
  enterController(): void {
    const scope = store.getStore();
    if (scope) scope.trace.stage = "controller";
  },

  /**
   * A timed step. `fn` gets the step handle; its return value (or promise) is passed through.
   * A throw marks the step failed ("threw <Name>") and is rethrown unchanged.
   * `stage` forces the stage (middlewares mounted inside a router, after the controller stage began).
   */
  step<T>(type: LogEventType, message: string, fn: (step: Step) => T, options: { stage?: LogStage } = {}): T {
    const scope = store.getStore();
    if (!scope) return fn(NOOP_STEP);

    const inner: Scope = { trace: scope.trace, stage: options.stage ?? scope.stage };
    const event = record(inner, { type, message, level: "DEBUG" });
    inner.step = event;
    const t0 = Date.now();

    const handle: Step = {
      line: (text) => void event.children.push(sanitizeText(text)),
      done: (detail) => {
        if (detail !== undefined) event.detail = sanitizeText(detail);
      },
      fail: (detail) => {
        event.success = false;
        if (detail !== undefined) event.detail = sanitizeText(detail);
      },
    };
    const finish = () => {
      event.durationMs = Date.now() - t0;
    };
    const failWith = (err: unknown) => {
      finish();
      event.success = false;
      if (event.detail === undefined) event.detail = `threw ${err instanceof Error ? err.name : "error"}`;
    };

    try {
      const result = store.run(inner, () => fn(handle));
      if (isPromiseLike(result)) {
        return Promise.resolve(result).then(
          (value) => {
            finish();
            return value;
          },
          (err: unknown) => {
            failWith(err);
            throw err;
          },
        ) as T;
      }
      finish();
      return result;
    } catch (err) {
      failWith(err);
      throw err;
    }
  },

  /** A one-line event. */
  note(type: LogEventType, message: string, detail?: string, options: { stage?: LogStage } = {}): void {
    const scope = store.getStore();
    if (!scope) return;
    record(
      { ...scope, stage: options.stage ?? scope.stage },
      { type, message, detail, level: type === "WARN" ? "WARN" : "DEBUG" },
    );
  },

  /** A child line on the innermost open step (validators). Nothing when no step is open. */
  line(text: string): void {
    store.getStore()?.step?.children.push(sanitizeText(text));
  },

  /** Sets the outcome line of the innermost open step (for helpers called inside a step). */
  done(detail: string): void {
    const step = store.getStore()?.step;
    if (step) step.detail = sanitizeText(detail);
  },

  /** SQL timing from KnexSqlUtilities: a line on the open step, else its own SQL event. Never values. */
  sql(label: string, durationMs: number): void {
    const scope = store.getStore();
    if (!scope) return;
    if (scope.step) scope.step.children.push(`${label} - ${durationMs}ms`);
    else record(scope, { type: "SQL", message: label, durationMs });
  },

  /** An unexpected (500) error: where it was caught, the sanitised message + cause chain, and the stack. */
  error(source: string, error: unknown): void {
    const scope = store.getStore();
    if (!scope) return;
    const err = error instanceof Error ? error : null;
    record(scope, {
      type: "ERROR",
      message: `Unhandled exception in ${source}`,
      detail: `${err?.name ?? "Error"}: ${err ? err.message : String(error)}${describeCause(error)}`,
      stack: stackFrames(error),
      level: "ERROR",
      success: false,
    });
  },

  /** A typed (4xx) exception: its name and code, plus the line that threw it. */
  rejected(error: { name: string; code?: string }, source?: string): void {
    const scope = store.getStore();
    if (!scope) return;
    const site = throwSite(error);
    record(scope, {
      type: "WARN",
      message: `${error.name}${source ? ` in ${source}` : ""}`,
      detail: error.code,
      children: site ? [site] : [],
      level: "WARN",
    });
  },

  /** The response sent to the client, sanitised (success bodies are summarised at render). */
  response(statusCode: number, body: unknown): void {
    const scope = store.getStore();
    if (!scope) return;
    scope.trace.statusCode = statusCode;
    if (scope.trace.omitResponseBody) {
      scope.trace.response = "[omitted: log data]";
      return;
    }
    scope.trace.response = summarise(sanitizeResponse(statusCode, body), statusCode);
  },

  /**
   * Replaces the logged request body with a caller-reduced version (the contact form keeps only field
   * lengths). Only the value patterns run on it, so "[11 chars]" isn't re-masked as free text.
   */
  replacePayload(payload: unknown): void {
    const scope = store.getStore();
    if (scope) scope.trace.payload = sanitizeStrings(payload);
  },

  /** For routes whose response is itself log data, so the Log Searcher doesn't re-log logs. */
  omitResponseBody(): void {
    const scope = store.getStore();
    if (scope) scope.trace.omitResponseBody = true;
  },

  /**
   * Writes the finished trace: request-log file (always), console (full tree in dev, one access
   * line in prd), and one Telegram alert per chat in `telegramChatIds`.
   */
  flush(t: RequestTrace, options: { telegramChatIds?: number[] } = {}): void {
    const duration = Date.now() - t.startTime;
    const lines = renderTrace(t, duration);

    writeTraceToFile(t, lines.join("\n"), duration);
    if (IS_PRD) console.log(renderAccessLine(t, duration));
    else lines.forEach((line) => console.log(line));

    const chatIds = options.telegramChatIds;
    if (logSender && chatIds?.length) {
      const compact = renderCompact(t);
      for (const chatId of chatIds) logSender(compact, chatId);
    }
  },
};

// ── Success-body summarising (keeps logs small; errors stay whole) ──
const MAX_ARRAY_ITEMS = 3;
const MAX_DEPTH = 5;

function summarise(value: unknown, statusCode: number, depth = 0): unknown {
  if (statusCode >= MIN_WARNING_STATUS) return value;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    // Short lists (roles, tags) stay readable; long ones become a count
    return value.length > MAX_ARRAY_ITEMS
      ? `[${value.length} items]`
      : value.map((item) => summarise(item, statusCode, depth + 1));
  }
  if (depth >= MAX_DEPTH) return "{…}";
  return Object.fromEntries(
    Object.entries(value).map(([field, fieldValue]) => [field, summarise(fieldValue, statusCode, depth + 1)]),
  );
}
