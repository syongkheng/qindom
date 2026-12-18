import { Exceptions } from "../exceptions/AppExceptions.js";
import { IDecodedTokenUser } from "../token/Token.types.js";
import { userIsOwner } from "../auth/Permission.js";
import { AnalyticsSystemService, toSystemDto } from "./AnalyticsSystem.service.js";
import { AnalyticsSystemDto, RegisteredSystem } from "./Analytics.types.js";

/** Who may view analytics dashboards: the OWNER (SYSTEM_R5) only. */
export class AnalyticsAccessService {
  constructor(private systems: AnalyticsSystemService) {}

  /** `GET /analytics/systems`: every active system for the OWNER, none for anyone else. */
  async visibleSystems(user: IDecodedTokenUser): Promise<AnalyticsSystemDto[]> {
    if (!userIsOwner(user)) return [];
    return (await this.systems.listActive()).map(toSystemDto);
  }

  /** The system's dashboard, or 403. The same 403 for "doesn't exist" and "not allowed", so keys can't be probed. */
  async viewableSystem(user: IDecodedTokenUser, key: string): Promise<RegisteredSystem> {
    const system = userIsOwner(user) ? await this.systems.getActive(key) : undefined;
    if (!system) throw new Exceptions.ForbiddenAccess();
    return system;
  }
}
