import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { ITB_AA_AUTH_USER } from "../models/databases/tb_aa_auth_user.js";
import {
  RecentRequestLogDto,
  RequestLogDaySummaryDto,
  RequestLogListDto,
  RequestLogListQuery,
  RequestLogMatchDto,
} from "../utils/logging/RequestLog.types.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { RequestLogSearch } from "../utils/logging/RequestLogSearch.js";
import { Roles, parseRoles } from "./Permission.js";
import { AA_AUTH_USER_TABLE } from "./AuthSession.service.js";
import { AuthAdminUserDto, AuthUpdatedDto } from "./Auth.types.js";
import { trace } from "../utils/logging/Trace.js";

const USER_NOT_FOUND = "User not found";
const OWN_OWNER_ROLE_REMOVAL = "You can't remove your own owner role";
const ADMIN_USER_COLUMNS = ["id", "username", "email", "system", "roles", "state", "last_logged_in_dt", "created_dt"];

export function toAdminUserDto(user: ITB_AA_AUTH_USER): AuthAdminUserDto {
  return {
    id: user.id!,
    username: user.username,
    email: user.email ?? null,
    system: user.system,
    roles: parseRoles(user.roles),
    state: user.state,
    lastLoggedInDt: user.last_logged_in_dt ?? null,
    createdDt: user.created_dt,
  };
}

/** OWNER-only user management and request-log search. The controller enforces the role. */
export class AuthAdminService {
  constructor(private db: KnexSqlUtilities) {}

  listUsers(): Promise<AuthAdminUserDto[]> {
    return trace.step("SERVICE", "List users", async (step) => {
      const rows = await this.db.find<ITB_AA_AUTH_USER>(
        AA_AUTH_USER_TABLE,
        { record_status: RecordStatus.ACTIVE },
        { columns: ADMIN_USER_COLUMNS, orderBy: "created_dt", orderDirection: "asc" },
      );
      step.done(`${rows.length} users`);
      return rows.map(toAdminUserDto);
    });
  }

  /**
   * Replaces a user's roles. The acting OWNER can't drop their own `SYSTEM_R5` (403; it would lock them
   * out of the admin pages). A missing or soft-deleted user → 404 (soft-deleted = gone).
   */
  async updateUserRoles(actorId: number, userId: number, roles: string[]): Promise<AuthUpdatedDto> {
    return trace.step("SERVICE", "Update user roles", async (step) => {
      if (actorId === userId && !roles.includes(Roles.OWNER)) {
        step.done("own owner role removal refused");
        throw new Exceptions.ForbiddenAccess(OWN_OWNER_ROLE_REMOVAL);
      }
      const activeUser = { id: userId, record_status: RecordStatus.ACTIVE };
      const user = await this.db.findOne<ITB_AA_AUTH_USER>(AA_AUTH_USER_TABLE, activeUser, ["id"]);
      if (!user) throw new Exceptions.NotFound(USER_NOT_FOUND);
      await this.db.update<ITB_AA_AUTH_USER>(AA_AUTH_USER_TABLE, activeUser, { roles: JSON.stringify(roles) });
      return { updated: true };
    });
  }

  /** Newest `limit` requests overall (summary fields only, for the dashboard widget). */
  recentRequestLogs(limit: number): RecentRequestLogDto[] {
    return RequestLogSearch.recent(limit);
  }

  /** Filtered request list over the retained days (Log Searcher's error browser), newest first. */
  listRequestLogs(query: RequestLogListQuery): RequestLogListDto {
    return RequestLogSearch.list(query);
  }

  /** Request / 4xx / 5xx counts per retained day. */
  requestLogSummary(): RequestLogDaySummaryDto[] {
    return RequestLogSearch.summary();
  }

  /** Every logged entry for one request id; 404 when the log files have none. */
  findRequestLogs(requestId: string): RequestLogMatchDto[] {
    const matches = RequestLogSearch.find(requestId);
    if (!matches.length) throw new Exceptions.NotFound("No log entries found for that Request ID");
    return matches;
  }
}
