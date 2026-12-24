import type { CorsOptions } from "cors";
import { Exceptions } from "../exceptions/AppExceptions.js";

// Reads are GET, mutations POST (user decision G1: DELETE dropped, no route or fndom call uses it).
const CORS_METHODS = "GET,POST,OPTIONS";
const PREFLIGHT_STATUS = 204;

/** `ALLOWED_ORIGINS` is a comma-separated list; blanks and surrounding spaces are ignored. */
export function parseAllowedOrigins(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

/**
 * Boot check (user decision G4): an empty/blank `ALLOWED_ORIGINS` would 403 every browser origin, so
 * the server refuses to start, like a missing `JWT_SECRET` / `DB_URL`.
 */
export function requireAllowedOrigins(raw: string | undefined): string[] {
  const origins = parseAllowedOrigins(raw);
  if (origins.length === 0) {
    throw new Error("ALLOWED_ORIGINS is not set (comma-separated browser origins, e.g. https://example.com)");
  }
  return origins;
}

const WILDCARD_MARKER = "://*.";
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Is `origin` in the allow-list? Plain entries match exactly. An entry like `https://*.awense.com` matches
 * ONE DNS label in place of `*` (`https://amy.awense.com`, not `https://a.b.awense.com` or the bare
 * `https://awense.com`); scheme and port must match exactly. Shared by the HTTP CORS check and the camera
 * dashboard WebSocket upgrade.
 */
export function isOriginInList(origin: string, list: readonly string[]): boolean {
  return list.some((entry) => {
    if (!entry.includes(WILDCARD_MARKER)) return entry === origin;
    const [scheme, rest] = entry.split(WILDCARD_MARKER);
    const prefix = `${scheme}://`;
    const suffix = `.${rest}`;
    if (!origin.startsWith(prefix) || !origin.endsWith(suffix)) return false;
    if (origin.length <= prefix.length + suffix.length) return false;
    return DNS_LABEL.test(origin.slice(prefix.length, origin.length - suffix.length));
  });
}

/**
 * Origin allow-list (exact entries plus `https://*.host` wildcards, see `isOriginInList`) with credentials. Requests without an `Origin` (Shortcuts, curl,
 * server-to-server) pass. A foreign origin gets `Exceptions.ForbiddenAccess` → ErrorHandler's 403
 * registry body (the browser hides it anyway; it shows up in curl and the logs).
 */
export function createCorsOptions(allowedOrigins: readonly string[]): CorsOptions {
  return {
    origin: (origin, callback) => {
      if (!origin || isOriginInList(origin, allowedOrigins)) return callback(null, true);
      callback(new Exceptions.ForbiddenAccess("Origin not allowed"));
    },
    methods: CORS_METHODS,
    credentials: true,
    optionsSuccessStatus: PREFLIGHT_STATUS,
  };
}
