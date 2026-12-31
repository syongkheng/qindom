# auth

Accounts, sessions and the OWNER admin pages. Mounted at `/auth` with `mw.std` (no token filter on the mount; routes that need a session add `MandatoryTokenFilter` themselves).

| File                          | Role                                                                      |
| ----------------------------- | ------------------------------------------------------------------------- |
| `Auth.controller.ts`          | Public + session routes; mounts the admin router at `/admin`              |
| `AuthAdmin.controller.ts`     | `/auth/admin/*` (OWNER only)                                              |
| `AuthRegistration.service.ts` | preflight, register, verify-email (OTP), resend                           |
| `AuthSession.service.ts`      | login, `issueSession`, logout revocation, password validate/update        |
| `AdminStepUp.ts`              | `requireOwner` (role + step-up token), used by every OWNER route app-wide |
| `AdminStepUp.service.ts`      | The emailed code behind the step-up (kept in memory)                      |
| `AuthAdmin.service.ts`        | user list, role updates (each change is logged: actor, target, old → new) |
| `Auth.validator.ts`           | Body/param validators; `validateUsername` is shared with `profile`        |
| `Auth.emailTemplate.ts`       | Pure builders for the OTP, admin code and password-changed emails         |
| `Auth.types.ts`               | `Auth*Body` / `Auth*Dto`, `UserState`                                     |
| `Permission.ts`               | `Roles`, `parseRoles`, `isValidRole`, `isOwner`, used app-wide            |

DB: `tb_aa_auth_user` (unique `username_system_active` among active rows).

## Security model (do not change without a decision)

- **Sessions:** the JWT is only ever sent as the httpOnly `jwt_token` cookie (+ readable `csrf_token`) via `setAuthCookies`; it is never in a response body. Each new session is stored in `tb_aa_auth_user.token`, and `MandatoryTokenFilter` rejects any cookie that isn't the stored token, so login / verify / password change revoke every other session. Roles are read from the DB row on every request, not from the JWT.
- **Admin step-up:** every OWNER route app-wide calls `requireOwner(req)` (`AdminStepUp.ts`), never `requireRole(OWNER)` on its own (test-enforced): the role (403 `forbidden_access`), then `X-Admin-Step-Up` (403 `admin_step_up_required`, never 401). The token is an HS256 JWT signed with a key derived by HMAC from `JWT_SECRET`, holding the user id and the SHA-256 of the session cookie, valid 12 h, so a new session needs a new code. The only OWNER routes without it are the two that earn it. There is no bypass in production: if mail is down, the admin routes stay shut.
- **Admin code:** 6 digits, kept in memory only (hash, session hash, 10 min expiry, 5 tries), used once; a restart drops it. A request needs 60 s since the last code, and at most 3 unused codes are sent per user per 15 min (`stepUpRequestLimiter`; a successful check resets the count and the cooldown); 10 failed checks per user per 15 min (`stepUpVerifyLimiter`). A failed send or an account without an email drops the new code (an earlier one keeps working) and costs no cooldown or quota. When `IS_DEV`, nothing is sent and `111111` is accepted.
- **Soft-deleted = gone:** every user read and write is scoped to `record_status = 'A'`. `issueSession` stores the token by `{ id, record_status: 'A' }` (never by `username_system`, which a soft-deleted twin row can share), password writes and role updates likewise; a role update for a missing or soft-deleted user is 404.
- **CSRF:** every non-GET route behind `MandatoryTokenFilter` needs `X-CSRF-Token` = `csrf_token` cookie.
- **Passwords:** bcrypt, 10 rounds (`BCRYPT_SALT_ROUNDS`). Strength: ≥ 8 chars with lower, upper, digit and symbol (mirrored in fndom `PasswordUtils.ts`). At most 72 UTF-8 bytes (`PASSWORD_MAX_BYTES`, bcrypt ignores the rest) everywhere a password is sent: a new password over it (register, update `newPassword`) → 400 `weak_password`; an existing one (login, verify-email, validate, update `currentPassword`) → 400 `invalid_request_<field>`.
- **Field caps** (tb_aa_auth_user column widths): `email` 255 chars, `system` 256 (trimmed), `username` 3–64 (trimmed). Over the cap → 400 `invalid_request_<field>` (an oversized email used to reach the insert and answer 500 `registration_failed`).
- **Password re-checks:** `/password/validate` and `/password/update` share `passwordCheckLimiter`: 10 failed attempts per user per 15 min (keyed on the session user id, so rotating IPs doesn't help), then 429. A wrong password on validate still answers 200 `{ isValid: false }` but counts (`countAsFailedAttempt`); update's 401 (and any 400) counts by status.
- **Owner lock-out:** an OWNER can't remove their own `SYSTEM_R5` via `POST /admin/users/:id/roles` (403 `forbidden_access` "You can't remove your own owner role"). Other users' roles, including other owners', can be changed freely.
- **Logs:** nothing auth logs can identify a user: emails are masked (`maskEmail`, "a****@example.com"), usernames reduced to their first letter, and passwords, OTPs, tokens and cookies are `[Redacted]` by the central sanitiser (`utils/logging/LogSanitizer.ts`), which also runs over every PM2 line (SMTP / driver errors). The log routes below answer with log data and don't re-log it.
- **OTP:** 6 random digits (`crypto.randomInt(0, 1_000_000)`, zero-padded; no modulo bias; injectable `generateCode` for tests), stored as `sha256Hex(code)`, valid 15 min (`OTP_TTL_MS`). Wrong codes **and wrong passwords** on `/verify-email` share one counter; at 5 (`MAX_VERIFY_ATTEMPTS`) every try is refused with 429 until a resend resets it.
- **Dev OTP bypass:** `111111` is accepted instead of the stored code only when `IS_DEV` (`NODE_ENV === "dev"`). It still needs the right password. fndom skips the real send in dev.
- **Squatting:** an unverified row whose OTP lapsed counts as free: preflight says register, and register soft-deletes it (matched by email or by username). `/verify-email` also requires the password the row was registered with, so whoever pre-registered someone else's email can't get the real owner to verify it.
- **Consent:** `/register` needs `consentVersion` (else 400 `consent_required`); `consent_dt` (server clock) and `consent_version` are stored on the user. Every session answer says `consented`; accounts without a record are asked once by fndom (`POST /consent`, first record kept). Nothing is backfilled, and the API doesn't block accounts (or `ss_` keys) that haven't agreed.
- **Systems:** register only accepts `system` in `REGISTER_SYSTEMS` (`["fnd"]`); login/verify accept any (older rows).
- **Enumeration:** `/resend-verify` always answers 200 `{ sent: true }` (bad body, unknown email, mail failure alike). `/preflight` and register do reveal whether an email has an account (by design: they route the login form).
- **Rate limits** (per `X-Real-IP`): preflight 30/15 min (`preflightLimiter`), register 5/h, login 10/15 min, verify-email 10/15 min, resend 3/15 min, admin 60/15 min; per user: password validate/update 10 failures/15 min (`passwordCheckLimiter`); plus the global 100/min. Every 429 is `{ success: false, message }`.

## Endpoints

Envelope: `{ code, status, data }`. Errors: `data = { code, message, fieldName, typeOfError, timestamp }`; fndom (`stores/authentication.ts`) maps `data.code`.

| Method | Path                 | Auth                               | Body                                                                    | `data` on 200                                                                                | Errors                                                                                                                                                                                                            |
| ------ | -------------------- | ---------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/preflight`         | none                               | `{ email, system }`                                                     | `{ exist, nextStep: "login" \| "register" }`                                                 | 400 `invalid_request_<field>`; 429 (`preflightLimiter`)                                                                                                                                                           |
| POST   | `/register`          | none                               | `{ username (3–64, trimmed), email, password, system, consentVersion }` | `{ requiresVerification: true, email }` + OTP email                                          | 400 `invalid_request_*` / `weak_password` / `consent_required`; 409 `email_already_registered` / `username_already_taken`; 500 `registration_failed`                                                              |
| POST   | `/verify-email`      | none                               | `{ email, system, code (6 digits), password }`                          | `{ username, roles, consented }` + Set-Cookie                                                | 400 `invalid_request_*` / `code_expired`; 401 `invalid_login_credentials` (unknown email, wrong password, wrong code); 409 `email_already_registered` (already verified: use `/login`); 429 `max_verify_attempts` |
| POST   | `/resend-verify`     | none                               | `{ email, system }`                                                     | `{ sent: true }` (always)                                                                    | none                                                                                                                                                                                                              |
| POST   | `/login`             | none                               | `{ email, password, system }`                                           | `{ username, roles, consented }` + Set-Cookie                                                | 400 `invalid_request_*`; 401 `invalid_login_credentials`; 403 `email_not_verified`                                                                                                                                |
| POST   | `/verification`      | cookie + CSRF                      | `{}`                                                                    | `{ username, roles, consented, exist: true }`                                                | 401 `token_invalid`, 403 `csrf_invalid` (envelope `status`)                                                                                                                                                       |
| POST   | `/consent`           | cookie + CSRF                      | `{ consentVersion }`                                                    | `{ consented: true }`                                                                        | 400 `consent_required`; 401 `token_invalid`, 403 `csrf_invalid`                                                                                                                                                   |
| POST   | `/logout`            | none (reads the cookie if present) | `{}`                                                                    | `{ loggedOut: true }`; clears both cookies, revokes the stored token if the JWT is valid     | none                                                                                                                                                                                                              |
| POST   | `/password/validate` | cookie + CSRF                      | `{ password }`                                                          | `{ isValid }`                                                                                | 400 `invalid_request_password` (missing or > 72 bytes); 429 after 10 wrong passwords (shared with update)                                                                                                         |
| POST   | `/password/update`   | cookie + CSRF                      | `{ currentPassword, newPassword }`                                      | `{ updated: true }` + new Set-Cookie (other sessions drop); notification email (best-effort) | 400 `weak_password` / `invalid_request_*`; 401 `invalid_login_credentials` (wrong current password); 429 (`passwordCheckLimiter`)                                                                                 |

Emails are lowercased and trimmed after the format check. Usernames are HTML-escaped in emails. The password-changed email carries no timestamp (the backend only deals in epoch ms; display is the client's job).

### Admin (`/auth/admin/*`)

Every route: `MandatoryTokenFilter` → `adminLimiter` (the request-log reads: `requestLogLimiter`, 60/min per user) → `requireOwner` (`SYSTEM_R5` read from the DB row, plus `X-Admin-Step-Up`). No cookie → 401 `token_invalid`; other roles → 403 `forbidden_access`; no valid step-up token → 403 `admin_step_up_required`. The `step-up` routes need the role only.

| Method | Path                                                   | Body / query                                          | `data` on 200                                                                                                       | Errors                                                                                                                                                           |
| ------ | ------------------------------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/admin/step-up/request`                               | `{}`                                                  | `{ sent: true, resendInSeconds }` + code email                                                                      | 400 `step_up_no_email`; 429 `step_up_cooldown` / `too_many_requests`; 502 `step_up_send_failed`                                                                  |
| POST   | `/admin/step-up/verify`                                | `{ code }` (6 digits)                                 | `{ token, expiresAt }`, never cached                                                                                | 400 `invalid_step_up_code` / `code_expired` / `invalid_request_code`; 429 `max_verify_attempts` / `too_many_requests`                                            |
| GET    | `/admin/users`                                         |                                                       | `[{ id, username, email, system, roles, state, lastLoggedInDt, createdDt }]` (oldest first; never passwords/tokens) |                                                                                                                                                                  |
| POST   | `/admin/users/:id/roles`                               | `{ roles: string[] }` (each `MODULE_R1-5` or `admin`) | `{ updated: true }`                                                                                                 | 400 `invalid_request_id` / `invalid_request_roles`; 403 `forbidden_access` (removing your own `SYSTEM_R5`); 404 `entity_not_found` (no active user with that id) |
| GET    | `/admin/request-logs`                                  | query, see below                                      | `{ items, nextCursor }` (newest first)                                                                              | 400 `invalid_request_<param>`; 429 (`requestLogLimiter`)                                                                                                         |
| GET    | `/admin/request-logs/summary`                          |                                                       | `{ days: [{ date, total, clientErrors, serverErrors }] }` (newest first)                                            | 429                                                                                                                                                              |

### Request-log search

`utils/logging/RequestLogStore.ts` keeps one line per finished request for 7 days: `{ t, id, method, path, status, errorCode, ms, ip, source?, userId?, error? }`. `error` is the sanitised 4xx message or 5xx stack and causes; bodies, query strings and headers are never kept. It starts empty: there is nothing from before it was deployed.

Both reads answer with `Cache-Control: no-store` and are not written into the log. Unknown paths aren't stored either.

| Query    | Meaning                                                                           |
| -------- | --------------------------------------------------------------------------------- |
| `q`      | case-insensitive part of the id, path, source, error code, error or IP (≤ 200)    |
| `path`   | case-insensitive part of the path                                                 |
| `method` | `GET`, `POST`, …                                                                  |
| `source` | the whole source label, case-insensitive (`main`, `budget`, `shortcut`, …)        |
| `status` | `errors` (default, 4xx + 5xx), `4xx`, `5xx`, `all`                                |
| `date`   | `YYYY-MM-DD` in Singapore time; absent = every day kept                           |
| `cursor` | `nextCursor` of the previous page                                                 |
| `limit`  | 1–200, default 50                                                                 |

## Tests

`AdminStepUp.test.ts`: the real app over a fake user table: every OWNER route refuses a request without the step-up token, which tokens are refused, and the code flow with its limits.

`Auth.test.ts`: in-process HTTP for every route (real controller, limiters and `MandatoryTokenFilter`; fake DB, stubbed mail and log search) pinning the security behaviour above, plus validator, helper, mapper, mail-builder and service unit tests (dev bypass on/off via the injected `devOtpBypass`), and the pure `stripRoles` of migration `20261126000300_strip_pphs_roles` (P1).
