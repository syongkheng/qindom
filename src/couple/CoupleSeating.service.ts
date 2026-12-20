import crypto from "crypto";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { ITB_COUPLE_GUEST } from "../models/databases/tb_couple_guest.js";
import { ITB_COUPLE_TABLE } from "../models/databases/tb_couple_table.js";
import { ITB_COUPLE_WEDDING } from "../models/databases/tb_couple_wedding.js";
import { COUPLE_GUEST_TABLE, COUPLE_TABLE_TABLE, COUPLE_WEDDING_TABLE } from "./Couple.constants.js";
import {
  CoupleSeatingPlanDto,
  CoupleSeatingSettingsDto,
  CoupleSeatingUpdateBody,
  CoupleSeatingWarningDto,
  CoupleTableDto,
  GuestStatus,
  TableShape,
} from "./Couple.types.js";
import { affectedRows, parseSeatingSettings, partyHeadcount } from "./Couple.utilities.js";
import { CoupleWeddingService } from "./CoupleWedding.service.js";

const GUEST_COLUMNS = ["id", "uuid", "status", "invited_seats", "attending_count", "baby_chairs", "table_id"] as const;
type SeatingGuest = Pick<ITB_COUPLE_GUEST, (typeof GUEST_COLUMNS)[number]>;

const toTableDto = (row: ITB_COUPLE_TABLE): CoupleTableDto => ({
  id: row.uuid,
  label: row.label,
  name: row.name,
  shape: row.shape as TableShape,
  capacity: row.capacity,
  x: row.pos_x,
  y: row.pos_y,
  rotation: row.rotation === 90 ? 90 : 0,
  sortOrder: row.sort_order,
});

/** Seats a party takes at its table: headcount, plus baby chairs when the couple counts them as seats. */
export function seatsUsed(guest: SeatingGuest, babyChairTakesSeat: boolean): number {
  return partyHeadcount(guest) + (babyChairTakesSeat && guest.status !== GuestStatus.DECLINED ? guest.baby_chairs : 0);
}

/** Over-capacity is allowed (Q6) and reported: one warning per table whose seated parties exceed its capacity. */
export function seatingWarnings(
  tables: Pick<ITB_COUPLE_TABLE, "id" | "uuid" | "capacity" | "sort_order">[],
  guests: SeatingGuest[],
  babyChairTakesSeat: boolean,
): CoupleSeatingWarningDto[] {
  const used = new Map<number, number>();
  for (const guest of guests) {
    if (guest.table_id === null || guest.status === GuestStatus.DECLINED) continue;
    used.set(guest.table_id, (used.get(guest.table_id) ?? 0) + seatsUsed(guest, babyChairTakesSeat));
  }
  return tables
    .filter((t) => (used.get(t.id as number) ?? 0) > t.capacity)
    .map((t) => ({
      code: "over_capacity",
      tableId: t.uuid,
      seatsUsed: used.get(t.id as number) ?? 0,
      capacity: t.capacity,
    }));
}

/** Tables and who sits where. The plan is saved whole, guarded by an optimistic version (§5.4). Owns `tb_couple_table`. */
export class CoupleSeatingService {
  constructor(
    private db: KnexSqlUtilities,
    private weddings: CoupleWeddingService,
    private now: () => number = Date.now,
  ) {}

  async plan(userId: number, weddingUuid: string): Promise<CoupleSeatingPlanDto> {
    return this.buildPlan(await this.weddings.loadOwned(userId, weddingUuid));
  }

  async update(userId: number, weddingUuid: string, body: CoupleSeatingUpdateBody): Promise<CoupleSeatingPlanDto> {
    const wedding = await this.weddings.loadOwned(userId, weddingUuid);
    if (body.version !== wedding.seating_version) throw new Exceptions.SeatingVersionConflict();

    // Validate everything that needs the database before the first write.
    const existingTables = await this.db.raw<Pick<ITB_COUPLE_TABLE, "id" | "uuid" | "wedding_id" | "record_status">[]>(
      `SELECT id, uuid, wedding_id, record_status FROM ${COUPLE_TABLE_TABLE} WHERE uuid IN (${body.tables.map(() => "?").join(", ") || "NULL"})`,
      body.tables.map((t) => t.id),
    );
    if (existingTables.some((t) => t.wedding_id !== wedding.id)) throw new Exceptions.ForbiddenAccess("Forbidden");

    const guests: SeatingGuest[] = await this.db.find<ITB_COUPLE_GUEST>(
      COUPLE_GUEST_TABLE,
      { wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
      { columns: GUEST_COLUMNS },
    );
    const guestsByUuid = new Map(guests.map((g) => [g.uuid, g]));
    for (const [guestUuid, tableUuid] of Object.entries(body.assignments)) {
      const guest = guestsByUuid.get(guestUuid);
      if (!guest) throw new Exceptions.ForbiddenAccess("Forbidden");
      if (tableUuid !== null && guest.status === GuestStatus.DECLINED) {
        throw new Exceptions.InvalidRequest(`assignments.${guestUuid}`, "format");
      }
    }

    // One transaction: a failure part-way rolls the version bump back too, so the client's retry still has
    // the version it loaded (G8). The version bump is the guard: of two racing saves only one updates a row.
    const now = this.now();
    await this.db.transaction(async (trx) => {
      const tx = new CoupleSeatingService(trx, this.weddings, () => now);
      const guard = await trx.raw(
        `UPDATE ${COUPLE_WEDDING_TABLE}
            SET seating_version = seating_version + 1, seating_settings = ?, updated_dt = ?
          WHERE id = ? AND seating_version = ? AND record_status = ?`,
        [JSON.stringify(body.settings), now, wedding.id, body.version, RecordStatus.ACTIVE],
      );
      if (affectedRows(guard) === 0) throw new Exceptions.SeatingVersionConflict();
      const tableIds = await tx.saveTables(wedding, body.tables, existingTables, now);
      await tx.saveAssignments(wedding.id, body.assignments, tableIds);
    });
    return this.buildPlan(await this.weddings.reload(wedding.id));
  }

  /** Upserts the posted tables, soft-deletes the rest (unseating their guests). Returns table uuid → internal id. */
  private async saveTables(
    wedding: ITB_COUPLE_WEDDING,
    tables: CoupleTableDto[],
    existing: Pick<ITB_COUPLE_TABLE, "id" | "uuid">[],
    now: number,
  ): Promise<Map<string, number>> {
    const knownIds = new Map(existing.map((t) => [t.uuid, t.id as number]));
    const ids = new Map<string, number>();

    for (const table of tables) {
      const columns = {
        label: table.label,
        name: table.name,
        shape: table.shape,
        capacity: table.capacity,
        pos_x: table.x,
        pos_y: table.y,
        rotation: table.rotation,
        sort_order: table.sortOrder,
        record_status: RecordStatus.ACTIVE,
        updated_dt: now,
      };
      const knownId = knownIds.get(table.id);
      if (knownId !== undefined) {
        await this.db.update<ITB_COUPLE_TABLE>(COUPLE_TABLE_TABLE, { id: knownId, wedding_id: wedding.id }, columns);
        ids.set(table.id, knownId);
      } else {
        const row = await this.db.insert<ITB_COUPLE_TABLE>(COUPLE_TABLE_TABLE, {
          ...columns,
          uuid: table.id || crypto.randomUUID(),
          wedding_id: wedding.id as number,
          created_dt: now,
        });
        ids.set(table.id, row.id as number);
      }
    }

    const kept = new Set(ids.values());
    const active = await this.db.find<ITB_COUPLE_TABLE>(
      COUPLE_TABLE_TABLE,
      { wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
      { columns: ["id"] },
    );
    const removed = active.map((t) => t.id as number).filter((id) => !kept.has(id));
    if (removed.length > 0) {
      const placeholders = removed.map(() => "?").join(", ");
      await this.db.raw(
        `UPDATE ${COUPLE_GUEST_TABLE} SET table_id = NULL, updated_dt = ? WHERE wedding_id = ? AND table_id IN (${placeholders})`,
        [now, wedding.id, ...removed],
      );
      await this.db.raw(
        `UPDATE ${COUPLE_TABLE_TABLE} SET record_status = ?, updated_dt = ? WHERE wedding_id = ? AND id IN (${placeholders})`,
        [RecordStatus.DELETED, now, wedding.id, ...removed],
      );
    }
    return ids;
  }

  /** One `UPDATE … CASE` for the posted assignments; guests left out are unchanged. */
  private async saveAssignments(
    weddingId: number | undefined,
    assignments: Record<string, string | null>,
    tableIds: Map<string, number>,
  ): Promise<void> {
    const entries = Object.entries(assignments);
    if (entries.length === 0) return;
    const cases = entries.map(() => "WHEN ? THEN ?").join(" ");
    const bindings: (string | number | null)[] = [];
    for (const [guestUuid, tableUuid] of entries) {
      bindings.push(guestUuid, tableUuid === null ? null : (tableIds.get(tableUuid) as number));
    }
    await this.db.raw(
      `UPDATE ${COUPLE_GUEST_TABLE} SET table_id = CASE uuid ${cases} ELSE table_id END, updated_dt = ?
        WHERE wedding_id = ? AND record_status = ? AND uuid IN (${entries.map(() => "?").join(", ")})`,
      [...bindings, this.now(), weddingId, RecordStatus.ACTIVE, ...entries.map(([guestUuid]) => guestUuid)],
    );
  }

  private async buildPlan(wedding: ITB_COUPLE_WEDDING): Promise<CoupleSeatingPlanDto> {
    const [tables, guests] = await Promise.all([
      this.db.find<ITB_COUPLE_TABLE>(
        COUPLE_TABLE_TABLE,
        { wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
        { orderBy: "sort_order" },
      ),
      this.db.find<ITB_COUPLE_GUEST>(
        COUPLE_GUEST_TABLE,
        { wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
        { columns: GUEST_COLUMNS },
      ),
    ]);
    const settings: CoupleSeatingSettingsDto = parseSeatingSettings(wedding.seating_settings);
    const tableUuids = new Map(tables.map((t) => [t.id as number, t.uuid]));
    const assignments: Record<string, string | null> = {};
    for (const guest of guests) {
      if (guest.status === GuestStatus.DECLINED) continue;
      assignments[guest.uuid] = guest.table_id === null ? null : (tableUuids.get(guest.table_id) ?? null);
    }
    return {
      version: wedding.seating_version,
      settings,
      tables: tables.map(toTableDto),
      assignments,
      warnings: seatingWarnings(tables, guests, settings.babyChairTakesSeat),
    };
  }
}
