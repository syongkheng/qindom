import crypto from "crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { APP_ENV, IS_DEV } from "../../config/env.js";
import { sanitizeError, sanitizeText } from "./LogSanitizer.js";
import { logTimestamp } from "./LogTime.js";
import { hideLibraryFrames } from "./StackFrames.js";

// All logging: plain lines on stdout/stderr (only ERROR goes to stderr), kept and rotated by PM2.
// The level is right-aligned, one space before what follows, so "ERROR 500" and "WARN 401" can be searched.
// Every line is sanitised. A line that belongs to a request, and every ERROR, carries a search ref;
// each further line of the same entry starts with it, so one grep returns the whole entry.

export const LogLevel = { OK: "OK", INFO: "INFO", WARN: "WARN", ERROR: "ERROR", DEBUG: "DEBUG" } as const;
export type LogLevel = (typeof LogLevel)[keyof typeof LogLevel];

const LEVEL_WIDTH = 5;
/** ANSI colour of the level (and a request's status); levels not listed stay plain. */
const LEVEL_COLOURS: Partial<Record<LogLevel, string>> = { OK: "32", WARN: "33", ERROR: "31" };
/** 12 hex chars (48 bits): the old 5-char ids collided within days of traffic. */
const REF_BYTES = 6;
/** Terminal escapes and stray returns (tabs and newlines stay). */
const UNPRINTABLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;

const requestRef = new AsyncLocalStorage<string>();

/** "req_0a1b2c3d4e5f": what a log entry is searched by. */
export const createLogRef = (prefix: "req" | "err") => `${prefix}_${crypto.randomBytes(REF_BYTES).toString("hex")}`;

/** Lines logged while `fn` (and whatever it starts) runs carry `ref`. */
export function runWithLogRef(ref: string, fn: () => void): void {
  requestRef.run(ref, fn);
}

/**
 * Colour in dev and prd (PM2 isn't a terminal, but `pm2 logs` shows the colours), never in tests,
 * which set no NODE_ENV. `NO_COLOR` (any value) turns it off.
 */
export function colourEnabled(appEnv: string = APP_ENV, noColour = process.env.NO_COLOR): boolean {
  return !noColour && (appEnv === "prd" || appEnv.startsWith("dev"));
}

/** `label` is the level, or for a request the level and status, coloured as one span. */
export function paint(level: LogLevel, label: string, inColour = colourEnabled()): string {
  const colour = LEVEL_COLOURS[level];
  const painted = colour && inColour ? `\u001b[${colour}m${label}\u001b[0m` : label;
  return " ".repeat(LEVEL_WIDTH - level.length) + painted;
}

/** `text` and `detail` must already be sanitised. One write per entry, so entries don't interleave. */
function write(level: LogLevel, text: string, ref: string, detail?: string, status?: number): void {
  const [first, ...rest] = text.replace(UNPRINTABLE, "").split("\n");
  if (detail) rest.push(...detail.replace(UNPRINTABLE, "").split("\n"));
  const label = status === undefined ? level : `${level} ${status}`;
  const lines = [`${logTimestamp()} ${paint(level, label)} ${first}`, ...rest.map((line) => `  ${ref} | ${line}`)];
  const print = level === LogLevel.ERROR ? console.error : console.log;
  print(lines.join("\n"));
}

/** "tag | message | ref"; the ref sits at the end of the first line. */
function tagged(level: LogLevel, tag: string, message: string, ref: string | undefined): void {
  const [first, ...rest] = message.split("\n");
  const head = ref ? `${tag} | ${first} | ${ref}` : `${tag} | ${first}`;
  write(level, [head, ...rest].join("\n"), ref ?? "");
}

export const logger = {
  info(tag: string, message: string): void {
    tagged(LogLevel.INFO, tag, sanitizeText(message), requestRef.getStore());
  },
  warn(tag: string, message: string): void {
    tagged(LogLevel.WARN, tag, sanitizeText(message), requestRef.getStore());
  },
  /** Always has a ref: the request's, else a new `err_` one. */
  error(tag: string, message: string): void {
    const ref = requestRef.getStore() ?? createLogRef("err");
    tagged(LogLevel.ERROR, tag, sanitizeError(hideLibraryFrames(message)), ref);
  },
  /** Dev only: never printed in prd. */
  debug(tag: string, message: string): void {
    if (IS_DEV) tagged(LogLevel.DEBUG, tag, sanitizeText(message), requestRef.getStore());
  },
  /** A request's line (RequestRecorder). `summary` (after the status) and `detail` must already be sanitised. */
  request(level: LogLevel, status: number, summary: string, ref: string, detail?: string): void {
    write(level, summary, ref, detail, status);
  },
};
