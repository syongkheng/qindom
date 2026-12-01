import { LogStage, RequestTrace } from "./Trace.types.js";
import { LogEmoji } from "../../constants/LogEmoji.js";
import { IS_PRD } from "../../config/env.js";
import { escapeTelegramHtml } from "../TelegramUtilities.js";
import { logTimestamp } from "./LogTime.js";

// Text output of a finished trace. The tree format is a contract: RequestLogParser.ts reads it
// back for the Log Searcher (and fndom renders the parsed result), so keep both in sync.

// `html` is Telegram HTML (parse_mode: "HTML"), already escaped.
export interface TelegramLogMessage {
  html: string;
  logSearcherUrl?: string;
}

/** HTTP status from which the response icon turns into a warning / an error. */
export const MIN_WARNING_STATUS = 400;
export const MIN_ERROR_STATUS = 500;

const INDENT = "│ ";
const END = "└─";
const MAX_SUCCESS_BODY_LINES = 40;

// fndom's Log Searcher page (reads ?requestId= and searches on load)
const LOG_SEARCHER_URL = IS_PRD ? "https://awense.com/admin/log-searcher" : "http://localhost:5173/admin/log-searcher";

const col = (value: string, width: number) => (value.length >= width ? value : value.padEnd(width));

// Console/Telegram are plain text — an emoji is the only "color" available there, unlike the
// Log Searcher frontend which renders its own icon.
function statusIcon(code?: number): string {
  if (code === undefined) return "";
  if (code >= MIN_ERROR_STATUS) return LogEmoji.error;
  if (code >= MIN_WARNING_STATUS) return LogEmoji.warning;
  return LogEmoji.success;
}

/**
 * The verbose request tree (request-log file, which the Log Searcher reads; console in dev):
 * payload, every event, stack traces, response body.
 */
export function renderTrace(trace: RequestTrace, duration: number): string[] {
  const lines: string[] = [];

  lines.push(`\n[${logTimestamp(trace.startTime)}] ${trace.protocol ?? "HTTP"} ${trace.method} ${trace.path}`);
  lines.push(`${INDENT}RequestId : ${trace.requestId}`);
  lines.push(`${INDENT}IP        : ${trace.ip}`);

  if (trace.payload) {
    lines.push(`${INDENT}Payload   : ${JSON.stringify(trace.payload, null, 0)}`);
  }

  lines.push("");

  let previousStage: LogStage | undefined;
  for (const event of trace.events) {
    // Stage marker whenever the pipeline stage changes (read back by RequestLogParser)
    if (event.stage && event.stage !== previousStage) {
      lines.push(`│ ── ${event.stage}`);
      previousStage = event.stage;
    }

    const icon = event.level === "ERROR" ? "✖" : "├─";

    lines.push(`${icon} ${col(event.type, 10)} ${event.message}`);

    if (event.children?.length) {
      event.children.forEach((child, index) => {
        const childPrefix =
          index === event.children.length - 1 && !event.detail && event.durationMs === undefined ? "└─" : "├─";

        lines.push(`│  ${childPrefix} ${child}`);
      });
    }

    const hasStack = !!event.stack?.length;

    if (event.detail) {
      const prefix = event.durationMs === undefined && !hasStack ? "└─" : "├─";
      lines.push(`│  ${prefix} ${event.detail}`);
    }

    if (event.durationMs !== undefined) {
      lines.push(`│  ${hasStack ? "├─" : "└─"} ${event.durationMs}ms`);
    }

    if (hasStack) {
      lines.push(`│  └─ stack`);
      event.stack!.forEach((frame) => lines.push(`│       ${frame}`));
    }

    lines.push("");
  }

  lines.push(`${END} RESPONSE ${trace.statusCode} ${statusIcon(trace.statusCode)}`);

  if (trace.response !== undefined) {
    let respLines = JSON.stringify(trace.response, null, 2).split("\n");
    const isSuccess = (trace.statusCode ?? 0) < MIN_WARNING_STATUS;
    if (isSuccess && respLines.length > MAX_SUCCESS_BODY_LINES) {
      const hidden = respLines.length - MAX_SUCCESS_BODY_LINES;
      respLines = [...respLines.slice(0, MAX_SUCCESS_BODY_LINES), `… (${hidden} more lines)`];
    }
    lines.push(`   ${END} ${respLines[0]}`);
    for (let i = 1; i < respLines.length; i++) {
      lines.push(`   ${respLines[i]}`);
    }
  }

  lines.push(`\nDuration: ${duration}ms\n`);

  return lines;
}

/** One access line for prd stdout (the full tree only goes to the request-log file). */
export function renderAccessLine(trace: RequestTrace, duration: number): string {
  return `${logTimestamp(trace.startTime)} | ${trace.requestId} ${trace.method} ${trace.path} ${trace.statusCode ?? "-"} ${duration}ms`;
}

/**
 * Telegram alert: one access-log line, e.g.
 *   127.0.0.1 - - [07/Jan/2026 00:01:25] "POST /login HTTP/1.1" 200 -
 * The full tree, bodies and stack are behind the Log Searcher link.
 */
export function renderCompact(trace: RequestTrace): TelegramLogMessage {
  const [date, time] = logTimestamp(trace.startTime).split(" ");
  const [year, month, day] = date.split("-");
  const monthName = new Date(Date.UTC(2000, Number(month) - 1, 1)).toLocaleString("en-US", {
    month: "short",
    timeZone: "UTC",
  });
  const stamp = `${day}/${monthName}/${year} ${time.slice(0, 8)}`;
  const route = trace.path.split("?")[0];
  const httpVersion = trace.httpVersion ?? "1.1";

  const line = `${trace.ip} - - [${stamp}] "${trace.method} ${route} HTTP/${httpVersion}" ${trace.statusCode ?? "-"} -`;

  return {
    html: `<code>${escapeTelegramHtml(line)}</code>`,
    logSearcherUrl: `${LOG_SEARCHER_URL}?requestId=${encodeURIComponent(trace.requestId)}`,
  };
}
