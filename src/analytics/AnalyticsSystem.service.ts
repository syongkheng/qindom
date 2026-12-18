import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { ITB_ANALYTICS_SYSTEM } from "../models/databases/tb_analytics_system.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { Time } from "../constants/Time.js";
import { parseStoredBreakpoints, parseStoredOrigins } from "./Analytics.validator.js";
import {
  AnalyticsSystemAdminDto,
  AnalyticsSystemBody,
  AnalyticsSystemDto,
  RegisteredSystem,
} from "./Analytics.types.js";
import { trace } from "../utils/logging/Trace.js";
import { logger } from "../utils/logging/Logger.js";

export const ANALYTICS_SYSTEM_TABLE = "tb_analytics_system";
const CACHE_TTL_MS = Time.MINUTE_MS;
const REGISTRY_COLUMNS = ["system_key", "display_name", "breakpoints", "allowed_origins", "record_status"] as const;

/** A JSON column → its parsed value, or undefined (logged) when it isn't JSON. */
function readJsonColumn(raw: string, column: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    logger.error("AnalyticsSystemService", `Bad ${column} JSON: ${toMessage(err)}`);
    return undefined;
  }
}

/** A malformed JSON column reads as an empty list, so one bad row never breaks ingest. */
export function toRegisteredSystem(row: ITB_ANALYTICS_SYSTEM): RegisteredSystem {
  return {
    key: row.system_key,
    displayName: row.display_name,
    breakpoints: parseStoredBreakpoints(readJsonColumn(row.breakpoints, "breakpoints")) ?? [],
    allowedOrigins: parseStoredOrigins(readJsonColumn(row.allowed_origins, "allowed_origins")) ?? [],
    active: row.record_status === RecordStatus.ACTIVE,
  };
}

export const toSystemDto = ({ key, displayName, breakpoints }: RegisteredSystem): AnalyticsSystemDto => ({
  key,
  displayName,
  breakpoints,
});

export const toSystemAdminDto = (system: RegisteredSystem): AnalyticsSystemAdminDto => ({
  ...toSystemDto(system),
  allowedOrigins: system.allowedOrigins,
  active: system.active,
});

/**
 * The analytics whitelist. Active systems = tb_analytics_system rows with record_status 'A'.
 * Reads go through a 60 s in-memory cache (single PM2 process, shared by every instance);
 * writes here and in AnalyticsReportService invalidate it.
 */
export class AnalyticsSystemService {
  private static cache: { at: number; systems: Map<string, RegisteredSystem> } | null = null;

  constructor(private db: KnexSqlUtilities) {}

  static invalidate(): void {
    AnalyticsSystemService.cache = null;
  }

  private async registry(): Promise<Map<string, RegisteredSystem>> {
    const cached = AnalyticsSystemService.cache;
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      trace.done("cache hit");
      return cached.systems;
    }
    const rows = await this.db.find<ITB_ANALYTICS_SYSTEM>(
      ANALYTICS_SYSTEM_TABLE,
      {},
      { orderBy: "id", columns: REGISTRY_COLUMNS },
    );
    const systems = new Map(rows.map((r) => [r.system_key, toRegisteredSystem(r)]));
    AnalyticsSystemService.cache = { at: Date.now(), systems };
    trace.done("cache miss");
    return systems;
  }

  /** Active system by key, or undefined if unknown/disabled. */
  getActive(key: string): Promise<RegisteredSystem | undefined> {
    return trace.step("SERVICE", "Analytics system lookup", async () => {
      const system = (await this.registry()).get(key);
      return system?.active ? system : undefined;
    });
  }

  /** Whether a system with this key exists (active or disabled). */
  exists(key: string): Promise<boolean> {
    return trace.step("SERVICE", "Analytics system exists", async () => {
      return (await this.registry()).has(key);
    });
  }

  /** Active systems in registry (id) order. */
  listActive(): Promise<RegisteredSystem[]> {
    return trace.step("SERVICE", "List active analytics systems", async () => {
      return [...(await this.registry()).values()].filter((s) => s.active);
    });
  }

  /** Every system incl. disabled ones, for the owner's admin page. */
  listAdmin(): Promise<AnalyticsSystemAdminDto[]> {
    return trace.step("SERVICE", "List analytics systems", async () => {
      return [...(await this.registry()).values()].map(toSystemAdminDto);
    });
  }

  /** Creates or updates the system by key; `active: false` disables it (record_status 'D'). */
  upsert(input: AnalyticsSystemBody): Promise<void> {
    return trace.step("SERVICE", "Save analytics system", async (step) => {
      step.done(input.key);
      const now = Date.now();
      const data = {
        display_name: input.displayName,
        breakpoints: JSON.stringify(input.breakpoints),
        allowed_origins: JSON.stringify(input.allowedOrigins),
        record_status: input.active ? RecordStatus.ACTIVE : RecordStatus.DELETED,
        updated_dt: now,
      };
      const existing = await this.db.findOne<ITB_ANALYTICS_SYSTEM>(ANALYTICS_SYSTEM_TABLE, { system_key: input.key }, [
        "id",
      ]);
      if (existing) {
        await this.db.update<ITB_ANALYTICS_SYSTEM>(ANALYTICS_SYSTEM_TABLE, { id: existing.id }, data);
      } else {
        await this.db.insert<ITB_ANALYTICS_SYSTEM>(ANALYTICS_SYSTEM_TABLE, {
          ...data,
          system_key: input.key,
          created_dt: now,
        });
      }
      AnalyticsSystemService.invalidate();
    });
  }
}
