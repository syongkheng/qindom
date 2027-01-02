## Middlewares

The request pipeline. Global order (see `src/app.ts` and MINDMAP "Middleware stack"): `RestRequestLogger` → CORS → security headers → cookieParser → `globalLimiter` → body parsers → the route's preset chain → router → 404 catch-all (registry `Exceptions.NotFound`) → `ErrorHandler`.

Route groups get their chain **only** from `presets.ts` (`mw.*`); routers add per-route `MandatoryTokenFilter` / `OptionalTokenFilter` / limiters only when some of their routes need them.

| Preset            | Chain                                                                | Used by                           |
| ----------------- | -------------------------------------------------------------------- | --------------------------------- |
| `mw.std`          | RequestHeaderFilter                                                  | open routers (auth, analytics, …) |
| `mw.auth`         | RequestHeaderFilter → MandatoryTokenFilter                           | JWT routers (applepay, camera, …) |
| `mw.ssKey`        | RequestHeaderFilter → RequestApiKeyFilter("ss")                      | `/v2/ss` (iPhone Shortcuts)       |
| `mw.housePublic`  | houseViewLimiter                                                     | `/house/view/:token`              |
| `mw.contactPublic` | RequestHeaderFilter                                                 | `/contact`                        |
| `mw.guestbook`    | guestbookIpLimiter → RequestHeaderFilter                             | `/guestbook` (guests, wall)       |
| `mw.guestbookAdmin` | failure limiter → header + token filters → per-user limiter        | `/guestbook/admin`                |

---

### RestRequestLogger

The app's first middleware (not part of any preset), so CORS refusals, 429s, unreadable bodies and unknown paths are logged too. Sets `req.requestId` (`req_<12 hex>`, also the `X-Request-Id` header, which CORS exposes to the sites). On `finish` it hands the request to `utils/logging/RequestRecorder.ts`, which writes the terminal line and the `RequestLogStore` record (the admin log search). A client that leaves first gets one entry too, once the handler ends the response (a failure included), marked `client_aborted`; 499 if nothing answers within `ABORT_ANSWER_WAIT_MS`.

`UnmatchedPath.ts` (`markUnmatched`, right after the logger) asks the route table whether any route answers the path and method, so an unknown path stays out of the stored log even when CORS, the rate limit or a body parser refuses it first.

- Terminal: `date time LEVEL status METHOD path [source] Nms ip` (level right-aligned); a 4xx (`WARN`) adds `| code: reason | ref` on the same line; a 5xx (`ERROR`) adds that and the stack and causes on further lines, each starting with the ref. Lines logged while the request is served carry the same ref. See CODING_STYLE §4b.
- `source` comes from `requestSource` (Origin, else Referer, else what was called).
- A signed-out `POST /auth/verification` (401) is `OK`: it is an ordinary answer.
- Not logged: successful preflights. Printed but not stored: unknown paths (mostly bots). Printed but not stored: `/auth/admin/request-logs*` reads.
- Log-only reasons for bodies without a `data.code` are set in `res.locals.errorCode` (`token_invalid`, `csrf_invalid`, `api_key_missing` / `api_key_invalid`, `too_many_requests`, body-parser's `entity.*`). Response bodies are unchanged.
- A failure while logging is caught and logged.

### RequestHeaderFilter

- `User-Agent` required → else **400** `invalid_request_user-agent`.
- `POST` must send `Content-Type: application/json` (charset allowed) → else **415** `unsupported_media_type`. Bodyless POSTs send `{}`.
- Both are thrown and answered by `ErrorHandler` (registry shape, envelope status = HTTP status text).

### MandatoryTokenFilter / OptionalTokenFilter / resolveSessionUser (`TokenFilter.ts`)

- JWT from the httpOnly `jwt_token` cookie, verified (HS256) and compared with `tb_aa_auth_user.token` for an active user (`username_system`, `record_status = 'A'`): logout / password change revoke it. `req.user` = JWT claims + `id`, `externalId` and `roles` **from the DB row** (the JWT's own `id` is the external id; a numeric one is a bad JWT).
- CSRF double-submit on non-GET/HEAD/OPTIONS: `X-CSRF-Token` header must equal the `csrf_token` cookie (UTF-8 byte lengths compared first, then timing-safe; a same-character-count header with more bytes is a mismatch → 403, user decision M3). Checked **after** the session.
- Mandatory answers (fndom's HttpClient logs out on `401` + `status: "token_invalid"`, so these keep their custom envelope status and string `data`):

| Status | `status`        | `data`                                                  | When                                                                                              |
| ------ | --------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 401    | `token_invalid` | `Authentication required.`                              | no cookie                                                                                         |
| 401    | `token_invalid` | `Your session has expired. Please log in again.`        | JWT expired                                                                                       |
| 401    | `token_invalid` | `Invalid authentication. Please log in again.`          | bad JWT                                                                                           |
| 401    | `token_invalid` | `Your session is no longer valid. Please log in again.` | token rotated/revoked, user gone or soft-deleted                                                  |
| 403    | `csrf_invalid`  | `Invalid or missing CSRF token.`                        | valid session, CSRF missing/mismatched                                                            |
| 500    | `Ko`            | `Failed to check your session. Please try again later.` | the session lookup failed (DB down; user decision M2), logged with its cause; generic text in prd |

- Optional: never 401. No/bad/revoked token → visitor (`req.user` unset). A valid session on a mutating request still needs CSRF → the same 403. A failed lookup → the same 500 as Mandatory (M2).
- `resolveSessionUser(token)`: the same check for the camera dashboard WebSocket (returns user or null for a missing/invalid/revoked token; a failed lookup throws → the upgrade answers 500 (M2); CSRF is replaced by an Origin check there).

### RequestApiKeyFilter (`ApiKeyFilter.ts`)

- `x-api-key: <prefix>_<value>`, exactly one `_` (keys are hex; `ss_<key>_anything` is an invalid key, user decision M4); each mount names its accepted prefixes (only `ss` today). Looks up `sha256Hex(value)` in the prefix's table (`tb_siri_api_key`, active keys) and checks the owner has an active user row (`record_status = 'A'`; a soft-deleted owner counts as gone). The owner's id goes to `req.apiKeyUserId` → read it with `getApiKeyUserId(req)`; their external id to `req.apiKeyUserExternalId` (the request log).
- Any key failure (missing/empty header, malformed, wrong prefix, unknown or revoked key, owner row missing or soft-deleted) → **401** `{ code: 401, status: "Ko", data: "Unauthorized. Missing or invalid API key." }` (Shortcuts contract, kept as a plain string).
- A DB failure → **500** `{ code: 500, status: "Ko", data: "Failed to check the API key. Please try again later." }` (generic text in prd; user decision M2), logged with its cause.
- The raw key is never logged.

### Rate limiters (`RateLimiter.ts`)

Per-IP unless noted (X-Real-IP, IPv6 collapsed to /56, socket address if the header is missing), no `RateLimit-*` headers (they reveal the library and the quotas); a 429 is the standard envelope `{ code: 429, status: "TooManyRequestsException", data: { code: "too_many_requests", message } }` plus `Retry-After` (seconds). "Failures only" limiters count responses with status ≥ 400, plus 200s a handler flags with `countAsFailedAttempt(res)` (a wrong password on `/auth/password/validate`).

| Limiter                  | Limit / window | Notes                                                                                 |
| ------------------------ | -------------- | ------------------------------------------------------------------------------------- |
| `globalLimiter`          | 100 / 1 min    | every route except `/guestbook/*` and `POST /auth/verification` with a signed session |
| `loginLimiter`           | 10 / 15 min    |                                                                                       |
| `preflightLimiter`       | 30 / 15 min    | `/auth/preflight` (account existence)                                                 |
| `passwordCheckLimiter`   | 10 / 15 min    | failures only, keyed on `req.user.id`; `/auth/password/validate` + `/update` share it |
| `registerLimiter`        | 5 / 1 h        |                                                                                       |
| `verifyEmailLimiter`     | 10 / 15 min    |                                                                                       |
| `resendVerifyLimiter`    | 3 / 15 min     |                                                                                       |
| `adminLimiter`           | 60 / 15 min    | auth + analytics admin                                                                |
| `requestLogLimiter`      | 60 / 1 min     | per user, `GET /auth/admin/request-logs*`                                             |
| `stepUpRequestLimiter`   | 3 / 15 min     | per user, codes sent and not used (`/auth/admin/step-up/request`)                     |
| `stepUpVerifyLimiter`    | 10 / 15 min    | per user, failures only (`/auth/admin/step-up/verify`)                                |
| `weddingRsvpLimiter`     | 10 / 15 min    |                                                                                       |
| `houseViewLimiter`       | 60 / 1 min     |                                                                                       |
| `analyticsLimiter`       | 120 / 1 min    |                                                                                       |
| `analyticsReportLimiter` | 30 / 1 min     |                                                                                       |
| `cameraRegisterLimiter`  | 30 / 1 h       |                                                                                       |
| `cameraClaimIpLimiter`   | 10 / 15 min    | failures only                                                                         |
| `cameraClaimUserLimiter` | 5 / 15 min     | failures only, keyed on `req.user.id`                                                 |
| `guestbookIpLimiter`     | 3000 / 1 min   | public `/guestbook/*` (one venue Wi-Fi IP); these paths skip `globalLimiter`          |
| `guestbookAdmin*`        | 300 / 1 min    | per user; anonymous failures 100 / 1 min per IP                                       |
| `guestbookCreateLimiter` | 10 / 1 h       | per user, `POST /guestbook/admin/events`; refused requests don't count                |
| `notesCodeRequestLimiter` | 3 / 15 min    | per user, codes sent and not used (`…/notes/code`)                                    |
| `notesCodeVerifyLimiter` | 10 / 15 min    | per user, failures only (`…/notes/unlock`)                                            |
| `sessionCheckLimiter`    | 60 / 1 min     | per user, `POST /auth/verification` with a signed session                             |
| `guestbookTokenLimiter`  | 60 / 1 min     | keyed on the hashed `X-Guest-Token`                                                   |
| `domainLimiter`          | 30 / 1 min     | per user, `/domains`                                                                  |

Raw WebSocket upgrades never reach Express, so `createUpgradeLimiter({ windowMs, limit })` is a small synchronous fixed-window counter with the same key (X-Real-IP, IPv6 /56, socket address): `allow(req)` counts the attempt and returns whether it is within the limit. Used for `/camera/ws/phone`: `CAMERA_PHONE_UPGRADE_LIMIT` 60 per `CAMERA_PHONE_UPGRADE_WINDOW_MS` 15 min → 429 on the upgrade before any DB lookup.

### ErrorHandler

Last middleware; replaces Express's HTML error page (no stack leaks). `BaseException` → its status + registry body; http-errors 4xx (body-parser) → our fixed message per status; anything else → 500 generic message. A 5xx keeps its stack for the request's log entry. Headers already sent → handed to Express to close the connection.

Tests: `Middlewares.test.ts` and `RequestLogging.test.ts` (in-process, fake DB, log lines captured), `utils/logging/Logging.test.ts` (the lines through the real app).
