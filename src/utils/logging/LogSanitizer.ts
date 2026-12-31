// Everything that reaches the logs (console/PM2, request log, crash alerts) goes through here. Request and
// response bodies are never logged, so this only has to clean free text, error messages and paths.
// Secrets become "[Redacted]"; emails, phone numbers and NRICs are masked. IP addresses are kept.

export const REDACTED = "[Redacted]";
const MASK_CHAR = "*";
/** How many trailing characters are masked at most. */
const MASK_LENGTH = 5;

/** How many characters to mask: 5, or one fewer than the length for short values. */
const maskCount = (length: number) => Math.max(0, Math.min(MASK_LENGTH, length - 1));

/** Masks the last min(5, len-1) characters: "91234567" → "912*****". */
export function maskTail(value: string): string {
  const chars = Array.from(value);
  const count = maskCount(chars.length);
  return chars.slice(0, chars.length - count).join("") + MASK_CHAR.repeat(count);
}

/** Masks the first min(5, len-1) characters (PDPC partial-NRIC style): "S1234567A" → "*****567A". */
export function maskNric(value: string): string {
  const chars = Array.from(value);
  const count = maskCount(chars.length);
  return MASK_CHAR.repeat(count) + chars.slice(count).join("");
}

/** The tail rule on the local part, domain kept: "alice@gmail.com" → "a****@gmail.com". */
export function maskEmail(value: string): string {
  const at = value.lastIndexOf("@");
  if (at <= 0) return maskTail(value);
  return maskTail(value.slice(0, at)) + value.slice(at);
}

// Secrets first, so a token that also looks like something else is never half-masked.
const SECRET_PATTERNS: RegExp[] = [
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, // JWT
  /data:[\w/+.-]+;base64,[A-Za-z0-9+/=]+/g, // data URL
  /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g, // bcrypt hash
  /(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g, // Telegram bot token (also inside ".../bot<token>/...")
  /\b(?:ss|sk|pk)_[A-Za-z0-9]{8,}/gi, // API keys
  /(?<![A-Za-z0-9])[A-Fa-f0-9]{40,}(?![A-Za-z0-9])/g, // hashes, hex tokens
  /[A-Za-z0-9+/]{120,}={0,2}/g, // raw base64 blobs
];
/** The password of a connection URL: mysql://user:password@host. */
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/?#@"'<>]*:)[^\s/?"'<>]+(?=@)/gi;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
// "pin": "1234", otp=123456, code: 654321 (only OTP-shaped values: `code` is also the HTTP status)
const OTP_PAIR = /("?\b(?:otp|pin|code|verify_?code|pairing_?code)"?\s*[:=]\s*"?)\d{4,8}/gi;
// A secret is any name holding one of these words, however it is prefixed or cased (newPassword,
// csrf_token, x-api-key, DB_PW). Only the listed endings may follow, so that a reason such as
// "token_invalid: Authentication required." stays readable.
const SECRET_WORD =
  "(?:password|passwd|passphrase|pwd|[_-](?:pw|pass)|token|secret|api[_-]?key|private[_-]?key|read[_-]?key|" +
  "access[_-]?code|challenge|authorization|cookie|jwt)";
const SECRET_ENDING = "(?:[_-]?(?:hash|value|key|secret|token|string|confirm(?:ation)?|2)){0,2}";
// The value may be quoted, or a scheme + credential ("Authorization: Bearer x") redacted as one. Matching
// only from the start of a name keeps a long run of letters cheap.
const SECRET_PAIR = new RegExp(
  `((?<![\\w-])[\\w-]*?${SECRET_WORD}${SECRET_ENDING}["']?\\s*[:=]\\s*)` +
    `("[^"]*"|'[^']*'|(?:(?:Bearer|Basic)\\s+)?[^\\s,&;}]+)`,
  "gi",
);
// MySQL driver messages quote the offending value: Duplicate entry 'alice@x.com-fnd' for key …
const SQL_LITERAL = /\b(Duplicate entry|Incorrect [\w ]+ value:?|Truncated incorrect [\w ]+ value:?)\s*'[^']*'/g;

// Bounded to what an address can be (64 before the @, 253 after), so a long crafted path stays cheap: every
// request's path is sanitised, refused ones included.
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}/g;
const NRIC = /(?<![A-Za-z0-9])[STFGMstfgm]\d{7}[A-Za-z](?![A-Za-z0-9])/g;
// Not preceded/followed by a word char or "-", so uuids, request ids and ms timestamps are untouched.
const SG_PHONE = /(?<![\w+-])(?:\+65[ -]?)?[3689]\d{3}[ -]?\d{4}(?![\w-])/g;
const INTL_PHONE = /(?<![\w+-])\+\d{1,3}[ -]?\d(?:[ -]?\d){6,13}(?![\w-])/g;

/** Applies every value pattern to free text. Idempotent: masked output never matches again. */
export function sanitizeText(text: string): string {
  if (!text) return text;
  let out = text.replace(URL_PASSWORD, `$1${REDACTED}`);
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
  return out
    .replace(OTP_PAIR, `$1${REDACTED}`)
    .replace(SECRET_PAIR, (_, key: string, value: string) => {
      const quote = /^["']/.test(value) ? value[0] : "";
      return `${key}${quote}${REDACTED}${quote}`;
    })
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(SQL_LITERAL, `$1 '${REDACTED}'`)
    .replace(EMAIL, maskEmail)
    .replace(NRIC, maskNric)
    .replace(INTL_PHONE, maskTail)
    .replace(SG_PHONE, maskTail);
}

const MAX_ERROR_LENGTH = 4000;
/** Query strings inside an error message (a failed fetch names its URL). */
const URL_QUERY = /(https?:\/\/[^\s?"'<>]*)\?[^\s"'<>]*/gi;

/** An error message or stack made safe to keep: secrets and personal data masked, query strings dropped. */
export function sanitizeError(error: string): string {
  return sanitizeText(error.replace(URL_QUERY, "$1")).slice(0, MAX_ERROR_LENGTH);
}

// Case-insensitive: Express routes paths case-insensitively. These segments grant access, so they are secrets.
const SECRET_PATH_SEGMENTS: RegExp[] = [
  /(\/house\/view\/)[^/]+/gi,
  /(\/house\/share\/)[^/]+/gi,
  /(\/guestbook\/join\/)[^/]+/gi,
];
const CARD_LABEL_SEGMENT = /(\/applepay\/card-label\/)([^/]+)/gi;

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Decoded %0A and friends must not start a new log line or hide text in a terminal. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** A URL made safe to log: the query string and control characters are dropped, secret and card segments are masked. */
export function sanitizePath(url: string): string {
  let path = safeDecode(url.split("?")[0]).replace(CONTROL_CHARACTERS, "");
  for (const pattern of SECRET_PATH_SEGMENTS) path = path.replace(pattern, `$1${REDACTED}`);
  path = path.replace(CARD_LABEL_SEGMENT, (_, prefix: string, value: string) => prefix + maskTail(value));
  return sanitizeText(path);
}
