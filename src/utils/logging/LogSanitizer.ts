// The single privacy chokepoint for everything that reaches the logs (request tree file, Log
// Searcher, console/PM2, Telegram alerts). Every value is sanitised when it ENTERS the trace, so
// nothing downstream ever holds a raw value.
//
// Two treatments (see docs/CODING_STYLE.md "Log redaction"):
// - Personal data is MASKED so a log line can't identify a person:
//     identifiers (phone, card digits, coordinates)  last min(5, len-1) chars  "+6591234567" → "+65912*****"
//     emails                                          same rule on the local part  "alice@gmail.com" → "a****@gmail.com"
//     NRIC / FIN                                      PDPC style, first 5 chars   "S1234567A" → "*****567A"
//     names / usernames / file names                  first char of each word     "Jessica Tan" → "J****** T**"
//     free text (messages, notes, addresses, search)  length only                 "[Redacted 214 chars]"
//   IP addresses are deliberately kept (abuse tracking).
// - Security material is replaced by "[Redacted]": JWTs, cookies, API/read keys, OTPs, PINs,
//   access/pairing codes, passwords, hashes, tokens, blobs / base64 / data URLs.
//
// Structured data is classified by FIELD NAME (sanitizeValue); every string, whatever its field,
// also goes through the VALUE PATTERNS (sanitizeText), which catch the same data inside free text,
// error messages and SQL driver errors.

export const REDACTED = "[Redacted]";
const MASK_CHAR = "*";
/** How many trailing characters the identifier rule masks at most. */
const MASK_LENGTH = 5;
/** Longer strings are cut (payloads and responses alike) so blobs and big JSON can't flood the log. */
export const MAX_LOGGED_STRING_CHARS = 300;
const MAX_DEPTH = 12;

// =========================================================
// Masking primitives
// =========================================================

/** How many characters to mask: 5, or one fewer than the length for short values (5 → 4, 4 → 3 …). */
const maskCount = (length: number) => Math.max(0, Math.min(MASK_LENGTH, length - 1));

/** Masks the last min(5, len-1) characters: "91234567" → "912*****". */
export function maskTail(value: string): string {
  const chars = Array.from(value);
  const count = maskCount(chars.length);
  return chars.slice(0, chars.length - count).join("") + MASK_CHAR.repeat(count);
}

/** Masks the first min(5, len-1) characters (PDPC partial-NRIC style): "S1234567A" → "*****567A". */
export function maskHead(value: string): string {
  const chars = Array.from(value);
  const count = maskCount(chars.length);
  return MASK_CHAR.repeat(count) + chars.slice(count).join("");
}

/** The identifier rule on the local part, domain kept: "alice@gmail.com" → "a****@gmail.com". */
export function maskEmail(value: string): string {
  const at = value.lastIndexOf("@");
  if (at <= 0) return maskTail(value);
  return maskTail(value.slice(0, at)) + value.slice(at);
}

export const maskNric = maskHead;

/** First character of every word: "Jessica Tan" → "J****** T**". */
export function maskName(value: string): string {
  return value
    .split(/(\s+)/)
    .map((part) => {
      if (!part || /^\s+$/.test(part)) return part;
      const chars = Array.from(part);
      return chars[0] + MASK_CHAR.repeat(chars.length - 1);
    })
    .join("");
}

/** Free text keeps only its length. */
export const freeText = (value: string) => `[Redacted ${Array.from(value).length} chars]`;

// =========================================================
// Value patterns (any string, any field)
// =========================================================

// Secrets first, so a token that also looks like something else is never half-masked.
const SECRET_PATTERNS: RegExp[] = [
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, // JWT
  /data:[\w/+.-]+;base64,[A-Za-z0-9+/=]+/g, // data URL
  /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g, // bcrypt hash
  /(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g, // Telegram bot token (also inside ".../bot<token>/...")
  /\b(?:ss|iot|mcp|sk|pk)_[A-Za-z0-9]{8,}/gi, // API keys
  /(?<![A-Za-z0-9])[A-Fa-f0-9]{40,}(?![A-Za-z0-9])/g, // hashes, hex tokens
  /[A-Za-z0-9+/]{120,}={0,2}/g, // raw base64 blobs
];
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
// "pin": "1234", otp=123456, code: 654321 (only OTP-shaped values: `code` is also the HTTP status / error id)
const OTP_PAIR = /("?\b(?:otp|pin|code|verify_?code|pairing_?code)"?\s*[:=]\s*"?)\d{4,8}/gi;
// The value may be a scheme + credential ("Authorization: Bearer x"), redacted as one.
const SECRET_PAIR =
  /("?\b(?:password|passwd|token|secret|api_?key|read_?key|access_?code|challenge|authorization|cookie|jwt)"?\s*[:=]\s*)("[^"]*"|(?:(?:Bearer|Basic)\s+)?[^\s,&;}]+)/gi;
// MySQL driver messages quote the offending value: Duplicate entry 'alice@x.com-fnd' for key …
const SQL_LITERAL = /\b(Duplicate entry|Incorrect [\w ]+ value:?|Truncated incorrect [\w ]+ value:?)\s*'[^']*'/g;

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const NRIC = /(?<![A-Za-z0-9])[STFGMstfgm]\d{7}[A-Za-z](?![A-Za-z0-9])/g;
// Not preceded/followed by a word char or "-", so uuids, request ids and ms timestamps are untouched.
const SG_PHONE = /(?<![\w+-])(?:\+65[ -]?)?[3689]\d{3}[ -]?\d{4}(?![\w-])/g;
const INTL_PHONE = /(?<![\w+-])\+\d{1,3}[ -]?\d(?:[ -]?\d){6,13}(?![\w-])/g;

/** Applies every value pattern to free text. Idempotent: masked output never matches again. */
export function sanitizeText(text: string): string {
  if (!text) return text;
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
  out = out
    .replace(OTP_PAIR, `$1${REDACTED}`)
    .replace(SECRET_PAIR, (_, key: string, value: string) =>
      value.startsWith('"') ? `${key}"${REDACTED}"` : `${key}${REDACTED}`,
    )
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(SQL_LITERAL, `$1 '${REDACTED}'`)
    .replace(EMAIL, maskEmail)
    .replace(NRIC, maskNric)
    .replace(INTL_PHONE, maskTail)
    .replace(SG_PHONE, maskTail);
  return out;
}

// =========================================================
// Field classification (structured data)
// =========================================================

type FieldKind = "secret" | "email" | "phone" | "nric" | "name" | "freeText" | "mask";

// Compared after lower-casing and dropping "_"/"-" (api_key → apikey).
const FIELDS: Record<FieldKind, string[]> = {
  secret: [
    "password",
    "newpassword",
    "oldpassword",
    "currentpassword",
    "confirmpassword",
    "passwordhash",
    "token",
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "csrftoken",
    "jwt",
    "jwttoken",
    "jwtsecret",
    "bottoken",
    "tokendatajson",
    "secret",
    "clientsecret",
    "apikey",
    "apikeyhash",
    "keyhash",
    "tokenhash",
    "readkey",
    "readkeyhash",
    "accountkey",
    "xapikey",
    "xanalyticskey",
    "verifycode",
    "otp",
    "pin",
    "challenge",
    "accesscode",
    "pairingcode",
    "captchacode",
    "authorization",
    "cookie",
    "setcookie",
    "blob",
    "blobstring",
    "pfppicture",
    "pfppictureblob",
    "dataurl",
    "cardnumber",
    "cvv",
    "shortcode",
  ],
  email: ["email", "emailaddress", "replyto"],
  phone: ["phone", "phonenumber", "contactnumber", "contact", "mobile", "mobilenumber", "tel", "telephone"],
  nric: ["nric", "fin", "nricfin", "uin", "idnumber", "icnumber", "passport", "passportnumber"],
  name: [
    "name",
    "names",
    "fullname",
    "firstname",
    "lastname",
    "displayname",
    "username",
    "newusername",
    "oldusername",
    "guestname",
    "paxnames",
    "filename",
    "createdby",
    "updatedby",
    "owner",
    "ownerusername",
    "recipient",
    "recipientname",
  ],
  freeText: [
    "message",
    "notes",
    "note",
    "remarks",
    "remark",
    "desc",
    "description",
    "comment",
    "comments",
    "dietaryrestrictions",
    "mealpreference",
    "address",
    "q",
    "query",
    "smsbody",
    "clinic",
  ],
  mask: [
    "lat",
    "lng",
    "lon",
    "latitude",
    "longitude",
    "coordinates",
    "cardlast4",
    "postalcode",
    "postcode",
    "dob",
    "dateofbirth",
    "birthdate",
    "bankaccount",
    "accountnumber",
  ],
};

const FIELD_KIND = new Map<string, FieldKind>();
for (const [kind, names] of Object.entries(FIELDS) as [FieldKind, string[]][]) {
  for (const name of names) FIELD_KIND.set(name, kind);
}

const SUFFIX_KIND: [string, FieldKind][] = [
  ["password", "secret"],
  ["token", "secret"],
  ["secret", "secret"],
  ["apikey", "secret"],
  ["hash", "secret"],
  ["blob", "secret"],
  ["email", "email"],
  ["phone", "phone"],
  ["contactnumber", "phone"],
  ["username", "name"],
  ["fullname", "name"],
];

const normalise = (field: string) => field.toLowerCase().replace(/[_-]/g, "");

// `code` is also the HTTP status in every envelope and an error id ("invalid_request_code"),
// so only OTP-shaped values are hidden; `key` is also a module / label key, so only key-shaped ones.
const isOtpLike = (value: unknown) => typeof value === "string" && /^\d{4,8}$/.test(value);
const isKeyLike = (value: unknown) =>
  typeof value === "string" && (/^(ss|iot|mcp|sk|pk)_/i.test(value) || value.length >= 16);

function classify(field: string, value: unknown): FieldKind | undefined {
  const name = normalise(field);
  const exact = FIELD_KIND.get(name);
  if (exact) return exact;
  if (name === "code" && isOtpLike(value)) return "secret";
  if (name === "key" && isKeyLike(value)) return "secret";
  return SUFFIX_KIND.find(([suffix]) => name.endsWith(suffix))?.[1];
}

/** Masks one primitive value by kind. Objects/arrays are walked by the caller. */
function maskPrimitive(kind: FieldKind, value: string | number | boolean): unknown {
  if (kind === "secret") return REDACTED;
  if (typeof value === "boolean") return value;
  const text = String(value);
  switch (kind) {
    case "email":
      return maskEmail(text);
    case "phone":
      return text.includes("@") ? maskEmail(text) : maskTail(text);
    case "nric":
      return maskNric(text);
    case "name":
      return maskName(text);
    case "freeText":
      return freeText(text);
    case "mask":
      return maskTail(text);
  }
}

/**
 * Value patterns, then the length cap. Redacting first matters: a blob or token cut in half no
 * longer matches its pattern and would survive as a fragment.
 */
function sanitizeString(value: string): string {
  const chars = Array.from(sanitizeText(value));
  return chars.length > MAX_LOGGED_STRING_CHARS
    ? `${chars.slice(0, MAX_LOGGED_STRING_CHARS).join("")}… (+${chars.length - MAX_LOGGED_STRING_CHARS} chars)`
    : chars.join("");
}

/** Deep copy of `value` with personal data masked and secrets redacted. Never mutates the input. */
export function sanitizeValue(value: unknown): unknown {
  const seen = new WeakSet<object>();

  const walk = (current: unknown, depth: number, kind?: FieldKind): unknown => {
    if (current === null || current === undefined) return current;
    if (typeof current === "string" || typeof current === "number" || typeof current === "boolean") {
      if (kind && current !== "") return maskPrimitive(kind, current);
      return typeof current === "string" ? sanitizeString(current) : current;
    }
    if (typeof current !== "object") return kind ? REDACTED : String(current);
    if (current instanceof Date) return current.toISOString();
    if (Buffer.isBuffer(current) || ArrayBuffer.isView(current)) return REDACTED;
    if (kind === "secret") return REDACTED;
    if (depth > MAX_DEPTH) return "[…]";
    if (seen.has(current)) return "[Circular]";
    seen.add(current);

    // A classified array (paxNames: ["Ann", "Bob"]) masks each element by the field's kind.
    if (Array.isArray(current)) return current.map((item) => walk(item, depth + 1, kind));

    const out: Record<string, unknown> = {};
    for (const [field, fieldValue] of Object.entries(current)) {
      out[field] = walk(fieldValue, depth + 1, classify(field, fieldValue) ?? kind);
    }
    return out;
  };

  return walk(value, 0);
}

/**
 * Value patterns only (no field classification), for data a caller already reduced to safe
 * values, e.g. the contact form's field lengths: `{ message: "[11 chars]" }` must stay as it is.
 */
export function sanitizeStrings(value: unknown): unknown {
  if (typeof value === "string") return sanitizeString(value);
  if (Array.isArray(value)) return value.map(sanitizeStrings);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([field, v]) => [field, sanitizeStrings(v)]));
  }
  return value;
}

// =========================================================
// URLs
// =========================================================

// Case-insensitive: Express routes paths case-insensitively, so /House/View/<token> reaches the same handler.
// Capability segments: the path segment itself grants access, so it is a secret.
const SECRET_PATH_SEGMENTS: RegExp[] = [
  /(\/house\/view\/)[^/?#]+/gi,
  /(\/house\/share\/)[^/?#]+/gi,
  /(\/itinerary\/v\/)[^/?#]+/gi,
];
const MASKED_PATH_SEGMENTS: RegExp[] = [/(\/applepay\/card-label\/)([^/?#]+)/gi];

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Path rules + value patterns on the path, field rules on the query: "/x?email=a@b.c&pin=1" → "/x?email=a%40b.c…". */
export function sanitizePath(url: string): string {
  const queryStart = url.indexOf("?");
  let path = queryStart === -1 ? url : url.slice(0, queryStart);

  path = safeDecode(path);
  for (const pattern of SECRET_PATH_SEGMENTS) path = path.replace(pattern, `$1${REDACTED}`);
  for (const pattern of MASKED_PATH_SEGMENTS)
    path = path.replace(pattern, (_, prefix: string, value: string) => prefix + maskTail(value));
  path = sanitizeText(path);

  if (queryStart === -1) return path;
  const params = new URLSearchParams(url.slice(queryStart + 1));
  const cleaned = new URLSearchParams();
  for (const [field, value] of params.entries()) {
    const kind = classify(field, value);
    cleaned.append(field, String(kind && value !== "" ? maskPrimitive(kind, value) : sanitizeString(value)));
  }
  const query = cleaned.toString();
  return query ? `${path}?${query}` : path;
}
