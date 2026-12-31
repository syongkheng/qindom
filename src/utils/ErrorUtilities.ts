import { inspect } from "node:util";

/** For logs: an Error's message, a string as is, anything else spelled out (never "[object Object]"). */
export function toMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error !== "object" || error === null) return String(error);
  // an object that says what it is, is believed; a plain one is opened up
  const { toString } = error as { toString?: unknown };
  const describesItself = !!toString && toString !== Object.prototype.toString && !Array.isArray(error);
  return describesItself ? String(error) : inspect(error, { breakLength: Infinity, depth: 2 });
}
