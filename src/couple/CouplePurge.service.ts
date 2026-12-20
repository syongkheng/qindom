import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { AnalyticsDashboardService } from "../analytics/AnalyticsDashboard.service.js";
import { ITB_COUPLE_WEDDING } from "../models/databases/tb_couple_wedding.js";
import {
  COUPLE_ANALYTICS_SYSTEM,
  COUPLE_ANALYTICS_WEDDING_KEY,
  COUPLE_GUEST_TABLE,
  COUPLE_INTEREST_TABLE,
  COUPLE_RSVP_SUBMISSION_TABLE,
  COUPLE_STATION_TABLE,
  COUPLE_TABLE_TABLE,
  COUPLE_WEDDING_TABLE,
  INTEREST_RETENTION_AFTER_NOTIFIED_MS,
  PURGE_AFTER_EVENT_MS,
} from "./Couple.constants.js";
import { affectedRows } from "./Couple.utilities.js";

export interface PurgedWeddingDto {
  slug: string;
  guests: number;
  submissions: number;
  stations: number;
  tables: number;
  analyticsEvents: number;
}

export interface CouplePurgeResultDto {
  dryRun: boolean;
  weddings: PurgedWeddingDto[];
  /** Soft-deleted guests of weddings that were not themselves purged this run. */
  deletedGuests: number;
  interestRows: number;
}

/**
 * PDPA retention (contract G5): guest data is hard-deleted ~6 months (183 days) after the wedding, and
 * "notify me" emails 30 days after the owner announced the product. Dated weddings go 183 days after the event;
 * undated ones 183 days after `updated_dt` (else `created_dt`); deleted weddings 183 days after the deletion. Run by hand (`scripts/purge-couple-guests.ts`).
 * The wedding row, site content and orders stay: only personal data goes.
 */
export class CouplePurgeService {
  constructor(
    private db: KnexSqlUtilities,
    private analytics: AnalyticsDashboardService,
    private now: () => number = Date.now,
  ) {}

  async run(dryRun: boolean): Promise<CouplePurgeResultDto> {
    const now = this.now();
    const eventCutoff = now - PURGE_AFTER_EVENT_MS;
    // Soft-deleted weddings are included: "deleted" only hides data, the purge is what removes it.
    const due = await this.db.raw<ITB_COUPLE_WEDDING[]>(
      `SELECT * FROM ${COUPLE_WEDDING_TABLE}
        WHERE purged_dt IS NULL AND (
              (event_start_dt IS NOT NULL AND event_start_dt < ?)
           OR (event_start_dt IS NULL AND COALESCE(updated_dt, created_dt) < ?)
           OR (record_status = ? AND COALESCE(updated_dt, created_dt) < ?))`,
      [eventCutoff, eventCutoff, RecordStatus.DELETED, eventCutoff],
    );
    const weddings: PurgedWeddingDto[] = [];
    for (const wedding of due) weddings.push(await this.purgeWedding(wedding, dryRun, now));

    // Guests the couple deleted from a wedding that is still live: removed once the same retention has passed.
    const deletedGuests = await this.purgeDeletedGuests(dryRun, eventCutoff);

    const cutoff = now - INTEREST_RETENTION_AFTER_NOTIFIED_MS;
    const interestRows = dryRun
      ? Number(
          (
            await this.db.raw<{ n: number | string }[]>(
              `SELECT COUNT(*) AS n FROM ${COUPLE_INTEREST_TABLE} WHERE notified_dt IS NOT NULL AND notified_dt < ?`,
              [cutoff],
            )
          )[0]?.n ?? 0,
        )
      : affectedRows(
          await this.db.raw(`DELETE FROM ${COUPLE_INTEREST_TABLE} WHERE notified_dt IS NOT NULL AND notified_dt < ?`, [
            cutoff,
          ]),
        );
    return { dryRun, weddings, deletedGuests, interestRows };
  }

  private async purgeDeletedGuests(dryRun: boolean, cutoff: number): Promise<number> {
    const where = `record_status = ? AND COALESCE(updated_dt, created_dt) < ?`;
    const bindings = [RecordStatus.DELETED, cutoff];
    if (dryRun) {
      const rows = await this.db.raw<{ n: number | string }[]>(
        `SELECT COUNT(*) AS n FROM ${COUPLE_GUEST_TABLE} WHERE ${where}`,
        bindings,
      );
      return Number(rows[0]?.n ?? 0);
    }
    await this.db.raw(
      `DELETE FROM ${COUPLE_RSVP_SUBMISSION_TABLE}
        WHERE guest_id IN (SELECT id FROM (SELECT id FROM ${COUPLE_GUEST_TABLE} WHERE ${where}) AS gone)`,
      bindings,
    );
    return affectedRows(await this.db.raw(`DELETE FROM ${COUPLE_GUEST_TABLE} WHERE ${where}`, bindings));
  }

  private async purgeWedding(wedding: ITB_COUPLE_WEDDING, dryRun: boolean, now: number): Promise<PurgedWeddingDto> {
    const count = async (table: string): Promise<number> =>
      Number(
        (
          await this.db.raw<{ n: number | string }[]>(`SELECT COUNT(*) AS n FROM ${table} WHERE wedding_id = ?`, [
            wedding.id,
          ])
        )[0]?.n ?? 0,
      );
    const summary: PurgedWeddingDto = {
      slug: wedding.slug,
      guests: await count(COUPLE_GUEST_TABLE),
      submissions: await count(COUPLE_RSVP_SUBMISSION_TABLE),
      stations: await count(COUPLE_STATION_TABLE),
      tables: await count(COUPLE_TABLE_TABLE),
      analyticsEvents: 0,
    };
    if (dryRun) return summary;

    // Children first: guests reference tables, submissions reference guests.
    for (const table of [COUPLE_RSVP_SUBMISSION_TABLE, COUPLE_GUEST_TABLE, COUPLE_STATION_TABLE, COUPLE_TABLE_TABLE]) {
      await this.db.raw(`DELETE FROM ${table} WHERE wedding_id = ?`, [wedding.id]);
    }
    summary.analyticsEvents = await this.analytics.deleteEventsByProperty({
      system: COUPLE_ANALYTICS_SYSTEM,
      propertyKey: COUPLE_ANALYTICS_WEDDING_KEY,
      value: wedding.uuid,
    });
    await this.db.raw(
      `UPDATE ${COUPLE_WEDDING_TABLE}
          SET purged_dt = ?, angbao_counted = '{}', seating_version = seating_version + 1, updated_dt = ?
        WHERE id = ?`,
      [now, now, wedding.id],
    );
    return summary;
  }
}
