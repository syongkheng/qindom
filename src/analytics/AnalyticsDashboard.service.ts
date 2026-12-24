import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { ITB_ANALYTICS_EVENT } from "../models/databases/tb_analytics_event.js";
import { Time } from "../constants/Time.js";
import { SINGAPORE_UTC_OFFSET_MS } from "../constants/Locale.js";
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
const HOUR_MS = Time.HOUR_MS;
const TOP_PAGES_LIMIT = 10;
/** Page stored as "" (or NULL) is shown as the root. */
const ROOT_PAGE = "/";

type Count = number | string;

/** Event names the property summary counts besides page views. */
export const RSVP_START_EVENT = "rsvp_start";
const PROPERTY_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
/** Visitor identity in an event: `properties.visitorId`, else the tab's session id. */
const VISITOR_SQL = "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(properties, '$.visitorId')), session_id)";

export interface PropertySummaryQuery {
  system: string;
  /** Top-level key of `properties` (e.g. `weddingId`); letters and digits only. */
  propertyKey: string;
  value: string;
  from: number;
  to: number;
}

export interface PropertySummary {
  /** One row per Singapore day that has events (`t` = that day's Singapore midnight); callers zero-fill. */
  series: { t: number; views: number; visitors: number; rsvpStarts: number }[];
  totals: { views: number; visitors: number; rsvpStarts: number };
  devices: { size: string; visitors: number }[];
  /** Raw `referrer` of each visitor's first page view in range (null = none), with how many visitors. */
  firstReferrers: { referrer: string | null; visitors: number }[];
}

/** Start of the Singapore day containing `ms`. */
export function singaporeDayStart(ms: number): number {
  return Math.floor((ms + SINGAPORE_UTC_OFFSET_MS) / Time.DAY_MS) * Time.DAY_MS - SINGAPORE_UTC_OFFSET_MS;
}

/** Singapore midnights of the last `days` days, oldest first (the last is today). */
export function dailyRange(days: number, now = Date.now()): { from: number; starts: number[] } {
  const today = singaporeDayStart(now);
  const from = today - (days - 1) * Time.DAY_MS;
  return { from, starts: Array.from({ length: days }, (_, i) => from + i * Time.DAY_MS) };
}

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

  /**
   * Views, distinct visitors and `rsvp_start` events of the events whose `properties.<propertyKey>` equals
   * `value`, bucketed by Singapore day, plus the device split and first referrers. Uses the
   * `(system, event, created_at)` index, then filters on the JSON property (scan cost grows with the system's
   * volume in the window: fine for now, see the couple contract G6).
   */
  async propertySummary(q: PropertySummaryQuery): Promise<PropertySummary> {
    if (!PROPERTY_KEY_PATTERN.test(q.propertyKey)) throw new Exceptions.InvalidRequest("propertyKey", "format");
    const events = [...PAGE_VIEW_EVENTS, RSVP_START_EVENT];
    const base = `FROM ${ANALYTICS_EVENT_TABLE}
      WHERE \`system\` = ? AND event IN (${events.map(() => "?").join(", ")}) AND created_at >= ? AND created_at <= ?
        AND JSON_UNQUOTE(JSON_EXTRACT(properties, ?)) = ?`;
    const args = [q.system, ...events, q.from, q.to, `$.${q.propertyKey}`, q.value];
    const viewEvents = PAGE_VIEW_EVENTS.map(() => "?").join(", ");
    const counts = `SUM(event IN (${viewEvents})) AS views,
        COUNT(DISTINCT CASE WHEN event IN (${viewEvents}) THEN ${VISITOR_SQL} END) AS visitors,
        SUM(event = ?) AS rsvp_starts`;
    const countArgs = [...PAGE_VIEW_EVENTS, ...PAGE_VIEW_EVENTS, RSVP_START_EVENT];
    const viewsOnly = `${base} AND event IN (${viewEvents})`;
    const viewArgs = [...args, ...PAGE_VIEW_EVENTS];

    const [seriesRows, totalRows, deviceRows, referrerRows] = await Promise.all([
      this.db.raw<{ t: Count; views: Count; visitors: Count; rsvp_starts: Count }[]>(
        `SELECT FLOOR((created_at + ?) / ?) * ? - ? AS t, ${counts} ${base} GROUP BY t`,
        [SINGAPORE_UTC_OFFSET_MS, Time.DAY_MS, Time.DAY_MS, SINGAPORE_UTC_OFFSET_MS, ...countArgs, ...args],
      ),
      this.db.raw<{ views: Count | null; visitors: Count; rsvp_starts: Count | null }[]>(`SELECT ${counts} ${base}`, [
        ...countArgs,
        ...args,
      ]),
      this.db.raw<{ size: string; visitors: Count }[]>(
        `SELECT COALESCE(screen_size, ?) AS size, COUNT(DISTINCT ${VISITOR_SQL}) AS visitors ${viewsOnly} GROUP BY size`,
        [UNKNOWN, ...viewArgs],
      ),
      this.db.raw<{ referrer: string | null; visitors: Count }[]>(
        `SELECT e.referrer AS referrer, COUNT(*) AS visitors
           FROM ${ANALYTICS_EVENT_TABLE} e
           JOIN (SELECT MIN(id) AS mid ${viewsOnly} GROUP BY ${VISITOR_SQL}) first_view ON first_view.mid = e.id
          GROUP BY e.referrer`,
        viewArgs,
      ),
    ]);

    const total = totalRows[0];
    return {
      series: seriesRows.map((r) => ({
        t: Number(r.t),
        views: Number(r.views ?? 0),
        visitors: Number(r.visitors),
        rsvpStarts: Number(r.rsvp_starts ?? 0),
      })),
      totals: {
        views: Number(total?.views ?? 0),
        visitors: Number(total?.visitors ?? 0),
        rsvpStarts: Number(total?.rsvp_starts ?? 0),
      },
      devices: deviceRows.map((r) => ({ size: r.size, visitors: Number(r.visitors) })),
      firstReferrers: referrerRows.map((r) => ({ referrer: r.referrer, visitors: Number(r.visitors) })),
    };
  }

  /** Hard-deletes the events whose `properties.<propertyKey>` equals `value` (PDPA purge). Returns the rows removed. */
  async deleteEventsByProperty(q: Pick<PropertySummaryQuery, "system" | "propertyKey" | "value">): Promise<number> {
    if (!PROPERTY_KEY_PATTERN.test(q.propertyKey)) throw new Exceptions.InvalidRequest("propertyKey", "format");
    const result = await this.db.raw<{ affectedRows?: number }>(
      `DELETE FROM ${ANALYTICS_EVENT_TABLE} WHERE \`system\` = ? AND JSON_UNQUOTE(JSON_EXTRACT(properties, ?)) = ?`,
      [q.system, `$.${q.propertyKey}`, q.value],
    );
    return result?.affectedRows ?? 0;
  }
}
