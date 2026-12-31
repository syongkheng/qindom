import { describeDbError } from "../KnexSqlUtilities.js";
import { toMessage } from "../ErrorUtilities.js";
import { STACK_FRAME } from "./StackFrames.js";
import { sanitizeError } from "./LogSanitizer.js";

/** Deeper chains are cut: no real error wraps this many times. */
const MAX_CAUSES = 5;

/** One link of the chain. A driver error keeps only its code and masked message, never its SQL or values. */
function describeOne(error: unknown): string {
  if (!(error instanceof Error)) return toMessage(error);
  if (typeof (error as { sqlMessage?: unknown }).sqlMessage !== "string") return error.stack ?? error.message;
  const frames = (error.stack ?? "").split("\n").filter((line) => STACK_FRAME.test(line));
  return [describeDbError(error), ...frames].join("\n");
}

/** An error's stack followed by each `cause`'s. Not sanitised: whoever writes it does that. */
export function describeError(error: unknown): string {
  const chain = new Set<unknown>([error]);
  for (let cause = causeOf(error); cause != null && !chain.has(cause); cause = causeOf(cause)) {
    if (chain.size === MAX_CAUSES) break;
    chain.add(cause);
  }
  return Array.from(chain, describeOne).join("\nCaused by: ");
}

const causeOf = (error: unknown) => (error as { cause?: unknown } | null)?.cause;

/**
 * One line that says why, for a failure whose message doesn't: a failed `fetch` says only "fetch failed",
 * and the reason ("ENOTFOUND") sits further down `cause`, or in an AggregateError's `errors`. Gives the
 * codes found there, else the messages: "EFATAL: fetch failed (ENOTFOUND)". Sanitised, so a URL that
 * names the Telegram bot token is redacted.
 */
export function describeFailure(error: unknown): string {
  const message = toMessage(error);
  const codes = new Set<string>();
  const messages = new Set<string>();
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  while (queue.length > 0 && seen.size < MAX_CAUSES) {
    const link = queue.shift();
    if (typeof link !== "object" || link === null || seen.has(link)) continue;
    seen.add(link);
    const { code, message: said, cause, errors } = link as Partial<Record<string, unknown>>;
    if (link !== error) {
      if (typeof code === "string" && code) codes.add(code);
      else if (typeof said === "string" && said && !message.includes(said)) messages.add(said);
    }
    queue.push(cause, ...(Array.isArray(errors) ? errors : []));
  }
  // the top code is usually in the message already ("EFATAL: …")
  const reasons = [...(codes.size > 0 ? codes : messages)].filter((reason) => !message.includes(reason));
  return sanitizeError(reasons.length > 0 ? `${message} (${reasons.join(", ")})` : message);
}
