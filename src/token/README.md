## Token Service

No routes. Owns the session JWT: signing, verifying, and the settings both need.

| Export               | Purpose                                                                                                                                                                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signToken(payload)` | Signs `{ id, username, system, roles, lastLoggedInDt }` (`ISessionTokenPayload`; `id` = the user's external id). Throws `UnknownException` on failure.                                                                                                       |
| `verifyToken(token)` | Checks signature, algorithm and expiry; returns `ISessionTokenPayload`; a numeric or missing `id` is rejected. Throws jsonwebtoken errors unchanged (`TokenExpiredError` is told apart by `TokenFilter`). **No DB revocation check**: callers compare against `tb_aa_auth_user.token`. |
| `getJwtSecret()`     | Reads `JWT_SECRET` lazily (on call; see `config/README.md`). Called once at boot in `index.ts` to fail fast.                                                                                                                                 |
| `JWT_ALGORITHM`      | `"HS256"`, pinned for both sign and verify.                                                                                                                                                                                                  |
| `JWT_TTL_MS`         | 30 days. Also the auth cookie `maxAge` (`AuthCookieUtilities`).                                                                                                                                                                              |

`Token.types.ts`: `ISessionTokenPayload`, what the cookie holds, and `IDecodedTokenUser`, the type of `req.user` (global augmentation in `src/types/express/index.d.ts`): the payload with `id` (numeric, from the DB row) and `externalId`. `lastLoggedInDt` is null on a first login.

Used by: `auth` (login, logout revocation), `profile` (username change re-issues the token), `middlewares/TokenFilter` (Mandatory/Optional filters, `resolveSessionUser` for the camera WebSocket).
