import { IS_DEV } from "../../config/env.js";
import { sanitizeText } from "./LogSanitizer.js";
import { logTimestamp } from "./LogTime.js";

// Process lines (PM2 stdout/stderr): boot, external calls, failures outside or alongside a request.
// Request-scoped detail belongs in the request tree (`trace`), not here. Every line is sanitised.

const TAG_WIDTH = 30;

function line(level: string, tag: string, message: string): string {
  return `${logTimestamp()} | ${level.padEnd(5)} | ${tag.padEnd(TAG_WIDTH)} | ${sanitizeText(message)}`;
}

export const logger = {
  info(tag: string, message: string): void {
    console.log(line("INFO", tag, message));
  },
  warn(tag: string, message: string): void {
    console.warn(line("WARN", tag, message));
  },
  error(tag: string, message: string): void {
    console.error(line("ERROR", tag, message));
  },
  /** Dev only: never printed in prd. */
  debug(tag: string, message: string): void {
    if (IS_DEV) console.log(line("DEBUG", tag, message));
  },
};
