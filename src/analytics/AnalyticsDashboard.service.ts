import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { ITB_ANALYTICS_EVENT } from "../models/databases/tb_analytics_event.js";
import { Time } from "../constants/Time.js";
import { isOriginAllowed, normaliseEvent, PAGE_VIEW_EVENTS, UNKNOWN } from "./AnalyticsContract.js";
import { AnalyticsSystemService, toSystemDto } from "./AnalyticsSystem.service.js";
import {
  AnalyticsCollectBody,
  AnalyticsRequestMeta,
  AnalyticsSummaryBucketDto,
  AnalyticsSummaryDto,
  RegisteredSystem,
  SCREEN_SIZES,
} from "./Analytics.types.js";

export const ANALYTICS_EVENT_TABLE = "tb_analytics_event";
/** The account system whose people sign in (and so whose usernames analytics once stored). */
const USERNAME_SYSTEM = "fnd";
const CHUNK_SIZE = 1000;
const HOUR_MS = Time.HOUR_MS;
const TOP_PAGES_LIMIT = 10;
/** Page stored as "" (or NULL) is shown as the root. */
const ROOT_PAGE = "/";

type Count = number | string;

/** Zero-filled hourly buckets, oldest first. `from` is the start of the oldest hour. */
export function hourlyRange(hours: number, now = Date.now()): { from: number; starts: number[] } {
  const currentHour = Math.floor(now / HOUR_MS) * HOUR_MS;
  const from = currentHour - (hours - 1) * HOUR_MS;
  return { from, starts: Array.from({ length: hours }, (_, i) => from + i * HOUR_MS) };
}

/**
 * Build ordered buckets: every registry key (in registry order) is present even with 0,
 * followed by any extra keys seen in the data (e.g. 'unknown', or keys removed from the registry).
 */
export function orderBuckets(
  ordered: { key: string; label: string }[],
  views: Map<string, number>,
  sessions: Map<string, number>,
): AnalyticsSummaryBucketDto[] {
  const known = new Set(ordered.map((o) => o.key));
  const extras = [...new Set([...views.keys(), ...sessions.keys()])]
    .filter((k) => !known.has(k))
    .sort((a, b) => (a === UNKNOWN ? 1 : b === UNKNOWN ? -1 : a.localeCompare(b)));
  return [...ordered, ...extras.map((k) => ({ key: k, label: k }))].map((o) => ({
    key: o.key,
    label: o.label,
    views: views.get(o.key) ?? 0,
    sessions: sessions.get(o.key) ?? 0,
  }));
}

/** The account whose events are being made anonymous. */
export interface AnalyticsAccountRef {
  externalId: string;
  username: string;
  system: string;
  /** When the account was made (ms): a username on an older event was someone else's. */
  createdDt: number;
}

/**
 * Account deletion: the user's events keep only the external id, and neither they nor the signed-out events
 * of the same browser sessions keep an IP address or user agent. Events the old process wrote while external
 * ids were being deployed hold the username: they are given the external id. Compared byte for byte.
 *
 * Found by ordinary reads and written by primary key: `user_id` has no index, and an UPDATE filtered on it
 * would lock the whole table until the commit.
 */
export async function anonymiseAnalyticsEvents(
  tx: KnexSqlUtilities,
  { externalId, username, system, createdDt }: AnalyticsAccountRef,
): Promise<void> {
  const eventsOf = (userId: string, since?: number) =>
    tx.find<ITB_ANALYTICS_EVENT>(
      ANALYTICS_EVENT_TABLE,
      { user_id: userId },
      {
        columns: ["id", "session_id"],
        extraWhere: (query) => {
          query.whereRaw("CAST(user_id AS BINARY) = ?", [userId]);
          if (since !== undefined) query.where("created_at", ">=", since);
        },
      },
    );
  const own = await eventsOf(externalId);
  // only `fnd` accounts sign in, so only their usernames reached analytics
  const leftover = system === USERNAME_SYSTEM ? await eventsOf(username, createdDt) : [];

  const unidentified = { ip_address: null, user_agent: null };
  const writeByIds = async (events: ITB_ANALYTICS_EVENT[], data: Partial<ITB_ANALYTICS_EVENT>) => {
    for (const ids of chunked(events.map((event) => event.id!))) {
      await tx.updateMany<ITB_ANALYTICS_EVENT>(
        ANALYTICS_EVENT_TABLE,
        {},
        data,
        (query) => void query.whereIn("id", ids),
      );
    }
  };
  await writeByIds(own, unidentified);
  await writeByIds(leftover, { user_id: externalId, ...unidentified });

  for (const sessions of chunked([...new Set([...own, ...leftover].map((event) => event.session_id))])) {
    await tx.updateMany<ITB_ANALYTICS_EVENT>(
      ANALYTICS_EVENT_TABLE,
      {},
      unidentified,
      (query) => void query.whereNull("user_id").whereIn("session_id", sessions),
    );
  }
}

function chunked<T>(values: T[]): T[][] {
  const chunks: T[][] = [];
  for (let from = 0; from < values.length; from += CHUNK_SIZE) chunks.push(values.slice(from, from + CHUNK_SIZE));
  return chunks;
}

/** Ingest for POST /analytics/collect and the hourly dashboard summary, both on tb_analytics_event. */
export class AnalyticsDashboardService {
  constructor(
    private db: KnexSqlUtilities,
    private systems: AnalyticsSystemService,
    private now: () => number = Date.now,
  ) {}

  /** Stores one v1 event. Unknown/disabled system → 400; Origin not in the system's allowlist → 403. */
  async collect(body: AnalyticsCollectBody, origin: string | undefined, meta: AnalyticsRequestMeta): Promise<void> {
    const system = await this.systems.getActive(body.system);
    if (!system) throw new Exceptions.InvalidRequest("system");
    if (!isOriginAllowed(system, origin)) throw new Exceptions.ForbiddenAccess("Origin not allowed for this system");

    const e = normaliseEvent(system, body, this.now());
    await this.db.insert<ITB_ANALYTICS_EVENT>(ANALYTICS_EVENT_TABLE, {
      event: e.event,
      properties: JSON.stringify(e.properties),
      page: e.page,
      referrer: e.referrer,
      session_id: e.sessionId,
      user_id: meta.userId || undefined,
      ip_address: meta.ipAddress,
      user_agent: meta.userAgent,
      screen_width: e.screenWidth,
      screen_height: e.screenHeight,
      screen_breakpoint: e.screenBreakpoint,
      screen_size: e.screenSize,
      system: e.system,
      created_at: e.timestamp,
    });
  }

  async summary(system: RegisteredSystem, hours: number): Promise<AnalyticsSummaryDto> {
    const now = this.now();
    const { from, starts } = hourlyRange(hours, now);
    const base = `FROM ${ANALYTICS_EVENT_TABLE} WHERE \`system\` = ? AND event IN (?, ?) AND created_at >= ? AND created_at <= ?`;
    const args = [system.key, ...PAGE_VIEW_EVENTS, from, now];

    const [seriesRows, totalRows, viewSplitRows, sessionSplitRows, pageRows] = await Promise.all([
      this.db.raw<{ t: Count; views: Count; sessions: Count }[]>(
        `SELECT FLOOR(created_at / ?) * ? AS t, COUNT(*) AS views, COUNT(DISTINCT session_id) AS sessions
           ${base} GROUP BY t`,
        [HOUR_MS, HOUR_MS, ...args],
      ),
      this.db.raw<{ views: Count; sessions: Count }[]>(
        `SELECT COUNT(*) AS views, COUNT(DISTINCT session_id) AS sessions ${base}`,
        args,
      ),
      this.db.raw<{ bp: string; sz: string; views: Count }[]>(
        `SELECT COALESCE(screen_breakpoint, ?) AS bp, COALESCE(screen_size, ?) AS sz, COUNT(*) AS views
           ${base} GROUP BY bp, sz`,
        [UNKNOWN, UNKNOWN, ...args],
      ),
      // Each session counted once, by its most recent page view in range.
      this.db.raw<{ bp: string; sz: string; sessions: Count }[]>(
        `SELECT COALESCE(e.screen_breakpoint, ?) AS bp, COALESCE(e.screen_size, ?) AS sz, COUNT(*) AS sessions
             FROM ${ANALYTICS_EVENT_TABLE} e
             JOIN (SELECT MAX(id) AS mid ${base} GROUP BY session_id) latest ON latest.mid = e.id
            GROUP BY bp, sz`,
        [UNKNOWN, UNKNOWN, ...args],
      ),
      this.db.raw<{ page: string | null; views: Count }[]>(
        `SELECT page, COUNT(*) AS views ${base} GROUP BY page ORDER BY views DESC LIMIT ?`,
        [...args, TOP_PAGES_LIMIT],
      ),
    ]);

    const byHour = new Map(seriesRows.map((r) => [Number(r.t), r]));
    const series = starts.map((t) => {
      const r = byHour.get(t);
      return { t, views: Number(r?.views ?? 0), sessions: Number(r?.sessions ?? 0) };
    });

    const add = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);
    const bpViews = new Map<string, number>();
    const szViews = new Map<string, number>();
    for (const r of viewSplitRows) {
      add(bpViews, r.bp, Number(r.views));
      add(szViews, r.sz, Number(r.views));
    }
    const bpSessions = new Map<string, number>();
    const szSessions = new Map<string, number>();
    for (const r of sessionSplitRows) {
      add(bpSessions, r.bp, Number(r.sessions));
      add(szSessions, r.sz, Number(r.sessions));
    }

    return {
      system: toSystemDto(system),
      range: { from, to: now, bucket: "hour", hours },
      views: {
        total: Number(totalRows[0]?.views ?? 0),
        uniqueSessions: Number(totalRows[0]?.sessions ?? 0),
        series,
      },
      breakpoints: orderBuckets(
        system.breakpoints.map((b) => ({ key: b.key, label: b.label })),
        bpViews,
        bpSessions,
      ),
      sizes: orderBuckets(
        SCREEN_SIZES.map((s) => ({ key: s, label: s })),
        szViews,
        szSessions,
      ),
      topPages: pageRows.map((r) => ({ page: r.page || ROOT_PAGE, views: Number(r.views) })),
    };
  }
}
