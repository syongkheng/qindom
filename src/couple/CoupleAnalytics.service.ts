import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Time } from "../constants/Time.js";
import { SINGAPORE_UTC_OFFSET_MS } from "../constants/Locale.js";
import { AnalyticsDashboardService, dailyRange } from "../analytics/AnalyticsDashboard.service.js";
import {
  ANALYTICS_REFERRER_LIMIT,
  COUPLE_ANALYTICS_SYSTEM,
  COUPLE_ANALYTICS_WEDDING_KEY,
  COUPLE_RSVP_SUBMISSION_TABLE,
  DIRECT_REFERRER,
  OWN_HOST_SUFFIXES,
} from "./Couple.constants.js";
import { CoupleAnalyticsDto } from "./Couple.types.js";
import { CoupleWeddingService } from "./CoupleWedding.service.js";

type Count = number | string;
const KNOWN_SIZES = ["small", "medium", "large"] as const;

/** Host of a referrer URL, minus `www.`; null when it isn't a URL. */
function referrerHost(referrer: string): string | null {
  try {
    return new URL(referrer).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * Top referrer hosts (first referrer per visitor). No referrer, an unreadable one, or one of our own
 * hosts (the site itself, awense.com) counts as "Direct".
 */
export function topReferrers(
  rows: { referrer: string | null; visitors: number }[],
  limit = ANALYTICS_REFERRER_LIMIT,
): { source: string; visitors: number }[] {
  const bySource = new Map<string, number>();
  for (const { referrer, visitors } of rows) {
    const host = referrer ? referrerHost(referrer) : null;
    const isOwn = host !== null && OWN_HOST_SUFFIXES.some((own) => host === own || host.endsWith(`.${own}`));
    const source = host === null || isOwn ? DIRECT_REFERRER : host;
    bySource.set(source, (bySource.get(source) ?? 0) + visitors);
  }
  return [...bySource.entries()]
    .map(([source, visitors]) => ({ source, visitors }))
    .sort((a, b) => b.visitors - a.visitors || a.source.localeCompare(b.source))
    .slice(0, limit);
}

/** What the dashboard shows about a couple's site: traffic (from the analytics module) plus RSVP counts (ours). */
export class CoupleAnalyticsService {
  constructor(
    private db: KnexSqlUtilities,
    private weddings: CoupleWeddingService,
    private analytics: AnalyticsDashboardService,
    private now: () => number = Date.now,
  ) {}

  async report(userId: number, weddingUuid: string, days: number): Promise<CoupleAnalyticsDto> {
    const wedding = await this.weddings.loadOwned(userId, weddingUuid);
    const now = this.now();
    const { from, starts } = dailyRange(days, now);

    const [traffic, byDay, totals] = await Promise.all([
      this.analytics.propertySummary({
        system: COUPLE_ANALYTICS_SYSTEM,
        propertyKey: COUPLE_ANALYTICS_WEDDING_KEY,
        value: wedding.uuid,
        from,
        to: now,
      }),
      this.db.raw<{ t: Count; submissions: Count }[]>(
        `SELECT FLOOR((created_dt + ?) / ?) * ? - ? AS t, COUNT(*) AS submissions
           FROM ${COUPLE_RSVP_SUBMISSION_TABLE} WHERE wedding_id = ? AND created_dt >= ? AND created_dt <= ? GROUP BY t`,
        [SINGAPORE_UTC_OFFSET_MS, Time.DAY_MS, Time.DAY_MS, SINGAPORE_UTC_OFFSET_MS, wedding.id, from, now],
      ),
      this.db.raw<{ submissions: Count; guests: Count }[]>(
        `SELECT COUNT(*) AS submissions, COUNT(DISTINCT guest_id) AS guests
           FROM ${COUPLE_RSVP_SUBMISSION_TABLE} WHERE wedding_id = ? AND created_dt >= ? AND created_dt <= ?`,
        [wedding.id, from, now],
      ),
    ]);

    const trafficByDay = new Map(traffic.series.map((p) => [p.t, p]));
    const rsvpsByDay = new Map(byDay.map((r) => [Number(r.t), Number(r.submissions)]));
    const respondedGuests = Number(totals[0]?.guests ?? 0);
    const uniqueVisitors = traffic.totals.visitors;
    const deviceVisitors = new Map(traffic.devices.map((d) => [d.size, d.visitors]));

    return {
      range: { from, to: now, days },
      totals: {
        views: traffic.totals.views,
        uniqueVisitors,
        rsvpStarts: traffic.totals.rsvpStarts,
        rsvpSubmissions: Number(totals[0]?.submissions ?? 0),
        respondedGuests,
        rsvpRate: uniqueVisitors === 0 ? null : Math.min(1, respondedGuests / uniqueVisitors),
      },
      series: starts.map((t) => ({
        t,
        views: trafficByDay.get(t)?.views ?? 0,
        visitors: trafficByDay.get(t)?.visitors ?? 0,
        rsvps: rsvpsByDay.get(t) ?? 0,
      })),
      devices: [
        ...KNOWN_SIZES.map((size) => ({ size, visitors: deviceVisitors.get(size) ?? 0 })),
        { size: "unknown" as const, visitors: unknownVisitors(traffic.devices) },
      ],
      referrers: topReferrers(traffic.firstReferrers),
    };
  }
}

/** Visitors whose size isn't small/medium/large (stored as 'unknown' or anything else). */
function unknownVisitors(devices: { size: string; visitors: number }[]): number {
  return devices
    .filter((d) => !(KNOWN_SIZES as readonly string[]).includes(d.size))
    .reduce((sum, d) => sum + d.visitors, 0);
}
