import { describeDbError } from "../KnexSqlUtilities.js";
import { toMessage } from "../ErrorUtilities.js";
import { STACK_FRAME } from "./StackFrames.js";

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
