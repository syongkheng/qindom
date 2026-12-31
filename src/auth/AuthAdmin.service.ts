import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { ITB_AA_AUTH_USER } from "../models/databases/tb_aa_auth_user.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { Roles, parseRoles } from "./Permission.js";
import { logger } from "../utils/logging/Logger.js";
import { AA_AUTH_USER_TABLE } from "./AuthSession.service.js";
import { AuthAdminUserDto, AuthUpdatedDto } from "./Auth.types.js";

const LOG_TAG = "AuthAdminService";
const USER_NOT_FOUND = "User not found";
const OWN_OWNER_ROLE_REMOVAL = "You can't remove your own owner role";
const ADMIN_USER_COLUMNS = [
  "external_id",
  "username",
  "email",
  "system",
  "roles",
  "state",
  "last_logged_in_dt",
  "created_dt",
];

export function toAdminUserDto(user: ITB_AA_AUTH_USER): AuthAdminUserDto {
  return {
    id: user.external_id!,
    username: user.username,
    email: user.email ?? null,
    system: user.system,
    roles: parseRoles(user.roles),
    state: user.state,
    lastLoggedInDt: user.last_logged_in_dt ?? null,
    createdDt: user.created_dt,
  };
}

/** OWNER-only user management. The controller enforces the role. */
export class AuthAdminService {
  constructor(private db: KnexSqlUtilities) {}

  async listUsers(): Promise<AuthAdminUserDto[]> {
    const rows = await this.db.find<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { record_status: RecordStatus.ACTIVE },
      { columns: ADMIN_USER_COLUMNS, orderBy: "created_dt", orderDirection: "asc" },
    );

    return rows.map(toAdminUserDto);
  }

  /**
   * Replaces a user's roles. Both ids are external ids. The acting OWNER can't drop their own `SYSTEM_R5` (403; it would lock them
   * out of the admin pages). A missing or soft-deleted user → 404 (soft-deleted = gone).
   */
  async updateUserRoles(actorId: string, userId: string, roles: string[]): Promise<AuthUpdatedDto> {
    if (actorId === userId && !roles.includes(Roles.OWNER)) {
      throw new Exceptions.ForbiddenAccess(OWN_OWNER_ROLE_REMOVAL);
    }
    const user = await this.db.findOne<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { external_id: userId, record_status: RecordStatus.ACTIVE },
      ["id", "roles"],
    );
    if (!user) throw new Exceptions.NotFound(USER_NOT_FOUND);
    await this.db.update<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { id: user.id, record_status: RecordStatus.ACTIVE },
      { roles: JSON.stringify(roles) },
    );
    // Who gave or took away access isn't on the request line.
    const change = `${JSON.stringify(parseRoles(user.roles))} -> ${JSON.stringify(roles)}`;
    logger.info(LOG_TAG, `User ${actorId} changed the roles of user ${userId} (${change})`);
    return { updated: true };
  }
}
