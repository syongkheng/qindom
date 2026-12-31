/** The session JWT payload (`signToken` / `verifyToken`). */
export interface ISessionTokenPayload {
  /** `tb_aa_auth_user.external_id`, never the auto-increment id. */
  id: string;
  username: string;
  system: string;
  roles: string[];
  /** `tb_aa_auth_user.last_logged_in_dt` when the session was issued; null on the first login. */
  lastLoggedInDt: number | null;
}

/**
 * What the token filters put on `req.user` (declared globally in `src/types/express/index.d.ts`):
 * the payload, with `id`, `externalId` and `roles` read from the DB row.
 */
export interface IDecodedTokenUser extends Omit<ISessionTokenPayload, "id"> {
  /** The row's numeric id, for queries only: never sent to a client or written to a log. */
  id: number;
  externalId: string;
}
