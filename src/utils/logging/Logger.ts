import { IS_DEV } from "../../config/env.js";
import { sanitizeText } from "./LogSanitizer.js";
import { logTimestamp } from "./LogTime.js";

// All logging: plain lines on stdout/stderr, kept and rotated by PM2. Every line is sanitised.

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
