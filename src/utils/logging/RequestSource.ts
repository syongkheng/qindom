import { APEX_DOMAIN } from "../../domain/Domain.providers.js";
import { sanitizeText } from "./LogSanitizer.js";

/** The apex and `www` site. */
export const MAIN_SOURCE = "main";
export const DIRECT_SOURCE = "direct";
const MAX_SOURCE_LENGTH = 40;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** Callers that send neither Origin nor Referer, recognised by what they call. */
const PATH_SOURCES: [RegExp, string][] = [
  [/^\/v2\/ss(\/|$)/i, "shortcut"],
  [/^\/camera\/(device|ws\/phone)(\/|$)/i, "phone"],
  [/^\/connectivity(\/|$)/i, "health"],
];

export interface SourceInput {
  origin?: string;
  referer?: string;
  /** Without the query string. */
  path: string;
}

/** "budget" for `https://budget.awense.com`, another site's hostname, or null when the header names none. */
function hostSource(header: string | undefined): string | null {
  if (!header) return null;
  let host: string;
  try {
    host = new URL(header).hostname;
  } catch {
    return null; // "null" (a sandboxed page), or not a URL
  }
  if (!host) return null;
  if (host === APEX_DOMAIN) return MAIN_SOURCE;
  if (!host.endsWith(`.${APEX_DOMAIN}`)) return host;
  const [label] = host.split(".");
  return label === "www" ? MAIN_SOURCE : label;
}

/**
 * Which site or caller a request came from, for the logs. The headers are the caller's own claim, so this
 * is a label only and never decides what a request may do.
 */
export function requestSource({ origin, referer, path }: SourceInput): string {
  const source =
    hostSource(origin) ??
    hostSource(referer) ??
    PATH_SOURCES.find(([pattern]) => pattern.test(path))?.[1] ??
    DIRECT_SOURCE;
  return sanitizeText(source.replace(CONTROL_CHARACTERS, "")).slice(0, MAX_SOURCE_LENGTH);
}
