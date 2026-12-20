import crypto from "crypto";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { ITB_COUPLE_GUEST } from "../models/databases/tb_couple_guest.js";
import { ITB_COUPLE_STATION } from "../models/databases/tb_couple_station.js";
import { ITB_COUPLE_WEDDING } from "../models/databases/tb_couple_wedding.js";
import {
  COUPLE_GUEST_TABLE,
  COUPLE_STATION_TABLE,
  COUPLE_WEDDING_TABLE,
  MAX_STATIONS_PER_WEDDING,
  STATION_LAST_USED_INTERVAL_MS,
  STATION_TOKEN_BYTES,
  STATION_TOKEN_HINT_LENGTH,
} from "./Couple.constants.js";
import {
  AngbaoMethod,
  CoupleAngbaoBody,
  CoupleAngbaoCountedBody,
  CoupleCheckInBody,
  CoupleDeletedDto,
  CoupleGuestDto,
  CoupleReconciliationDto,
  CoupleStationBody,
  CoupleStationCreatedDto,
  CoupleStationDto,
  GuestSide,
  GuestSource,
  GuestStatus,
  StationGuestDto,
  StationGuestListDto,
  StationSessionDto,
  StationWalkInBody,
} from "./Couple.types.js";
import { activeRow, parseJson, partyHeadcount, toBool, toNumberOrNull } from "./Couple.utilities.js";
import { CoupleGuestService, TableLookup } from "./CoupleGuest.service.js";
import { CoupleWeddingService } from "./CoupleWedding.service.js";

const COUPLE_CHECKED_IN_BY = "Couple";
const UNSET_SIDE_KEY = "unset";
const SIDE_KEYS = [GuestSide.BRIDE, GuestSide.GROOM, GuestSide.BOTH] as const;
type CountedKey = (typeof SIDE_KEYS)[number];

/** Who a station request is for: resolved by `authenticate` from the `x-station-token` header. */
export interface StationContext {
  station: ITB_COUPLE_STATION;
  wedding: ITB_COUPLE_WEDDING;
}

const toStationDto = (row: ITB_COUPLE_STATION): CoupleStationDto => ({
  id: row.uuid,
  name: row.name,
  canRecordAngbao: toBool(row.can_record_angbao),
  tokenHint: row.token_hint,
  lastUsedAt: toNumberOrNull(row.last_used_dt),
  createdAt: Number(row.created_dt),
});

export function toStationGuestDto(row: ITB_COUPLE_GUEST, tables: TableLookup): StationGuestDto {
  const table = row.table_id === null ? undefined : tables.get(row.table_id);
  return {
    id: row.uuid,
    name: row.name,
    partyNames: parseJson<string[]>(row.party_names, []),
    side: row.side as GuestSide | null,
    status: row.status as GuestStatus,
    expectedCount: partyHeadcount(row),
    babyChairs: row.baby_chairs,
    tableLabel: table?.label ?? null,
    tableName: table?.name ?? null,
    checkedInAt: toNumberOrNull(row.checked_in_dt),
    checkedInCount: row.checked_in_count,
    angbaoRecorded: row.angbao_amount_cents !== null,
  };
}

/** Pure end-of-night reconciliation of recorded angbao against what the couple counted (§5.7). */
export function reconcileAngbao(
  guests: ITB_COUPLE_GUEST[],
  tables: TableLookup,
  counted: Partial<Record<CountedKey, number>>,
): CoupleReconciliationDto {
  const recorded = guests.filter((g) => g.angbao_amount_cents !== null);
  const total = recorded.reduce((sum, g) => sum + (g.angbao_amount_cents as number), 0);

  const side = new Map<string, { recordedCents: number; envelopes: number }>();
  const table = new Map<number | null, { recordedCents: number; envelopes: number }>();
  for (const g of recorded) {
    const amount = g.angbao_amount_cents as number;
    for (const [map, key] of [
      [side, g.side ?? UNSET_SIDE_KEY],
      [table, g.table_id],
    ] as const) {
      const entry = (map as Map<unknown, { recordedCents: number; envelopes: number }>).get(key) ?? {
        recordedCents: 0,
        envelopes: 0,
      };
      entry.recordedCents += amount;
      entry.envelopes += 1;
      (map as Map<unknown, typeof entry>).set(key, entry);
    }
  }

  const sideKeys = [...SIDE_KEYS, ...(side.has(UNSET_SIDE_KEY) ? [UNSET_SIDE_KEY] : [])];
  return {
    totalRecordedCents: total,
    envelopes: recorded.length,
    averagePerGuestCents: recorded.length === 0 ? null : Math.round(total / recorded.length),
    checkedInWithoutAngbao: guests.filter((g) => g.checked_in_dt !== null && g.angbao_amount_cents === null).length,
    bySide: sideKeys.map((key) => {
      const entry = side.get(key) ?? { recordedCents: 0, envelopes: 0 };
      const countedCents = key === UNSET_SIDE_KEY ? null : (counted[key as CountedKey] ?? null);
      return {
        key,
        recordedCents: entry.recordedCents,
        countedCents,
        differenceCents: countedCents === null ? null : countedCents - entry.recordedCents,
        envelopes: entry.envelopes,
      };
    }),
    byTable: [...table.entries()].map(([tableId, entry]) => ({
      tableId: tableId === null ? null : (tables.get(tableId)?.uuid ?? null),
      label: tableId === null ? null : (tables.get(tableId)?.label ?? null),
      ...entry,
    })),
  };
}

/** Usher stations, check-in and angbao (Big Day Pass). Owns `tb_couple_station`. */
export class CoupleBigDayService {
  constructor(
    private db: KnexSqlUtilities,
    private weddings: CoupleWeddingService,
    private guests: CoupleGuestService,
    private now: () => number = Date.now,
    private newToken: () => string = () => crypto.randomBytes(STATION_TOKEN_BYTES).toString("base64url"),
  ) {}

  // ── Couple side ───────────────────────────────────────────────────────────

  async listStations(userId: number, weddingUuid: string): Promise<CoupleStationDto[]> {
    const wedding = await this.unlockedWedding(userId, weddingUuid);
    const rows = await this.db.find<ITB_COUPLE_STATION>(
      COUPLE_STATION_TABLE,
      { wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
      { orderBy: "created_dt" },
    );
    return rows.map(toStationDto);
  }

  /** The plain token comes back once; only its SHA-256 is stored. */
  async createStation(userId: number, weddingUuid: string, body: CoupleStationBody): Promise<CoupleStationCreatedDto> {
    const wedding = await this.unlockedWedding(userId, weddingUuid);
    const count = await this.db.count<ITB_COUPLE_STATION>(COUPLE_STATION_TABLE, {
      wedding_id: wedding.id,
      record_status: RecordStatus.ACTIVE,
    });
    if (count >= MAX_STATIONS_PER_WEDDING) throw new Exceptions.InvalidRequest("stations", "limit");

    const token = this.newToken();
    const row = await this.db.insert<ITB_COUPLE_STATION>(COUPLE_STATION_TABLE, {
      uuid: crypto.randomUUID(),
      wedding_id: wedding.id as number,
      name: body.name,
      token_hash: sha256Hex(token),
      token_hint: token.slice(-STATION_TOKEN_HINT_LENGTH),
      can_record_angbao: body.canRecordAngbao === false ? 0 : 1,
      last_used_dt: null,
      revoked_dt: null,
      record_status: RecordStatus.ACTIVE,
      created_dt: this.now(),
      updated_dt: null,
    });
    return { ...toStationDto(row), token };
  }

  async updateStation(
    userId: number,
    weddingUuid: string,
    stationUuid: string,
    body: Partial<CoupleStationBody>,
  ): Promise<CoupleStationDto> {
    const wedding = await this.unlockedWedding(userId, weddingUuid);
    const station = await this.loadStation(wedding.id, stationUuid);
    const columns: Partial<ITB_COUPLE_STATION> = { updated_dt: this.now() };
    if (body.name !== undefined) columns.name = body.name;
    if (body.canRecordAngbao !== undefined) columns.can_record_angbao = body.canRecordAngbao ? 1 : 0;
    const [row] = await this.db.update<ITB_COUPLE_STATION>(COUPLE_STATION_TABLE, activeRow(station.id), columns);
    return toStationDto(row);
  }

  /** A lost link can't be shown again (only its hash is stored): rotate it. The old link stops working at once. */
  async rotateStation(userId: number, weddingUuid: string, stationUuid: string): Promise<CoupleStationCreatedDto> {
    const wedding = await this.unlockedWedding(userId, weddingUuid);
    const station = await this.loadStation(wedding.id, stationUuid);
    const token = this.newToken();
    const [row] = await this.db.update<ITB_COUPLE_STATION>(COUPLE_STATION_TABLE, activeRow(station.id), {
      token_hash: sha256Hex(token),
      token_hint: token.slice(-STATION_TOKEN_HINT_LENGTH),
      updated_dt: this.now(),
    });
    return { ...toStationDto(row), token };
  }

  async revokeStation(userId: number, weddingUuid: string, stationUuid: string): Promise<CoupleDeletedDto> {
    const wedding = await this.unlockedWedding(userId, weddingUuid);
    const station = await this.loadStation(wedding.id, stationUuid);
    const now = this.now();
    await this.db.update<ITB_COUPLE_STATION>(COUPLE_STATION_TABLE, activeRow(station.id), {
      record_status: RecordStatus.DELETED,
      revoked_dt: now,
      updated_dt: now,
    });
    return { deleted: 1 };
  }

  async checkIn(
    userId: number,
    weddingUuid: string,
    guestUuid: string,
    body: CoupleCheckInBody,
  ): Promise<CoupleGuestDto> {
    const wedding = await this.unlockedWedding(userId, weddingUuid);
    const guest = await this.guests.loadGuest(wedding.id, guestUuid);
    return this.guests.toDto(await this.applyCheckIn(guest, body, COUPLE_CHECKED_IN_BY));
  }

  async recordAngbao(
    userId: number,
    weddingUuid: string,
    guestUuid: string,
    body: CoupleAngbaoBody,
  ): Promise<CoupleGuestDto> {
    const wedding = await this.unlockedWedding(userId, weddingUuid);
    const guest = await this.guests.loadGuest(wedding.id, guestUuid);
    return this.guests.toDto(await this.applyAngbao(guest, body, COUPLE_CHECKED_IN_BY));
  }

  async reconciliation(userId: number, weddingUuid: string): Promise<CoupleReconciliationDto> {
    return this.buildReconciliation(await this.unlockedWedding(userId, weddingUuid));
  }

  /** What the couple counted per side: a key sent as `null` is cleared, one left out is unchanged. */
  async setCounted(
    userId: number,
    weddingUuid: string,
    body: CoupleAngbaoCountedBody,
  ): Promise<CoupleReconciliationDto> {
    const wedding = await this.unlockedWedding(userId, weddingUuid);
    const counted = parseJson<Partial<Record<CountedKey, number>>>(wedding.angbao_counted, {});
    for (const key of SIDE_KEYS) {
      const value = body[key];
      if (value === null) delete counted[key];
      else if (value !== undefined) counted[key] = value;
    }
    await this.db.update<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, activeRow(wedding.id), {
      angbao_counted: JSON.stringify(counted),
      updated_dt: this.now(),
    });
    return this.buildReconciliation(await this.weddings.reload(wedding.id));
  }

  // ── Usher side (no account: the station token is the credential) ──────────

  /**
   * Resolves the `x-station-token` to its station + wedding. A missing, unknown or revoked token → one
   * 403 `forbidden_access`; a wedding without a live Big Day Pass → 403 `feature_locked`.
   */
  async authenticate(token: string | undefined): Promise<StationContext> {
    if (!token) throw new Exceptions.ForbiddenAccess("Forbidden");
    const station = await this.db.findOne<ITB_COUPLE_STATION>(COUPLE_STATION_TABLE, {
      token_hash: sha256Hex(token),
      record_status: RecordStatus.ACTIVE,
    });
    const wedding = station
      ? await this.db.findOne<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, activeRow(station.wedding_id))
      : undefined;
    if (!station || !wedding) throw new Exceptions.ForbiddenAccess("Forbidden");
    await this.weddings.requireBigDayPass(wedding.id);

    const now = this.now();
    if (station.last_used_dt === null || now - Number(station.last_used_dt) >= STATION_LAST_USED_INTERVAL_MS) {
      await this.db.update<ITB_COUPLE_STATION>(COUPLE_STATION_TABLE, activeRow(station.id), { last_used_dt: now });
    }
    return { station, wedding };
  }

  session({ station, wedding }: StationContext): StationSessionDto {
    return {
      stationName: station.name,
      canRecordAngbao: toBool(station.can_record_angbao),
      partnerOneName: wedding.partner_one_name,
      partnerTwoName: wedding.partner_two_name,
      eventStartAt: toNumberOrNull(wedding.event_start_dt),
    };
  }

  /** Everyone who hasn't declined, with arrival totals. Names and tables only: no contact details or amounts. */
  async stationGuests({ wedding }: StationContext): Promise<StationGuestListDto> {
    const [rows, tables] = await Promise.all([
      this.db.find<ITB_COUPLE_GUEST>(
        COUPLE_GUEST_TABLE,
        { wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
        { orderBy: "name" },
      ),
      this.guests.tableLookup(wedding.id),
    ]);
    const going = rows.filter((g) => g.status !== GuestStatus.DECLINED);
    const arrived = going.filter((g) => g.checked_in_dt !== null);
    return {
      guests: going.map((g) => toStationGuestDto(g, tables)),
      arrivedPeople: arrived.reduce((sum, g) => sum + (g.checked_in_count ?? partyHeadcount(g)), 0),
      expectedPeople: going.reduce((sum, g) => sum + partyHeadcount(g), 0),
      partiesToGo: going.length - arrived.length,
    };
  }

  /** A QR scan: the pass code is the party's invite code; 404 when it isn't in this wedding. */
  async stationPass({ wedding }: StationContext, code: string | null): Promise<StationGuestDto> {
    const row = code
      ? await this.db.findOne<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, {
          wedding_id: wedding.id,
          invite_code: code,
          record_status: RecordStatus.ACTIVE,
        })
      : undefined;
    if (!row) throw new Exceptions.NotFound("Pass not found");
    return toStationGuestDto(row, await this.guests.tableLookup(wedding.id));
  }

  async stationCheckIn(ctx: StationContext, guestUuid: string, body: CoupleCheckInBody): Promise<StationGuestDto> {
    const guest = await this.guests.loadGuest(ctx.wedding.id, guestUuid);
    const row = await this.applyCheckIn(guest, body, ctx.station.name);
    return toStationGuestDto(row, await this.guests.tableLookup(ctx.wedding.id));
  }

  async stationAngbao(ctx: StationContext, guestUuid: string, body: CoupleAngbaoBody): Promise<StationGuestDto> {
    if (!toBool(ctx.station.can_record_angbao)) throw new Exceptions.ForbiddenAccess("Forbidden");
    const guest = await this.guests.loadGuest(ctx.wedding.id, guestUuid);
    const row = await this.applyAngbao(guest, body, ctx.station.name);
    return toStationGuestDto(row, await this.guests.tableLookup(ctx.wedding.id));
  }

  /** A guest who turns up unlisted: added as attending (`walk_in`) and checked in at once. */
  async walkIn(ctx: StationContext, body: StationWalkInBody): Promise<StationGuestDto> {
    await this.guests.assertRoomForGuests(ctx.wedding.id, 1);
    const created = await this.guests.insertGuest(
      ctx.wedding.id,
      { name: body.name, side: body.side, invitedSeats: body.count, attendingCount: body.count },
      GuestSource.WALK_IN,
    );
    const row = await this.applyCheckIn(created, { checkedIn: true, count: body.count }, ctx.station.name);
    return toStationGuestDto(row, await this.guests.tableLookup(ctx.wedding.id));
  }

  // ── Shared ────────────────────────────────────────────────────────────────

  /** Check-in sets a state (never toggles), so replaying a queued call is safe. */
  private async applyCheckIn(guest: ITB_COUPLE_GUEST, body: CoupleCheckInBody, by: string): Promise<ITB_COUPLE_GUEST> {
    const now = this.now();
    let columns: Partial<ITB_COUPLE_GUEST>;
    if (!body.checkedIn) {
      columns = { checked_in_dt: null, checked_in_count: null, checked_in_by: null };
    } else {
      if (guest.status === GuestStatus.DECLINED) throw new Exceptions.InvalidRequest("guestId", "format");
      const maxCount = Math.max(guest.invited_seats, guest.attending_count ?? 0);
      const count = body.count ?? guest.attending_count ?? guest.invited_seats;
      if (count < 1 || count > maxCount) throw new Exceptions.InvalidRequest("count", "format");
      columns = { checked_in_dt: now, checked_in_count: count, checked_in_by: by };
    }
    const [row] = await this.db.update<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, activeRow(guest.id), {
      ...columns,
      updated_dt: now,
    });
    return row;
  }

  /** Angbao overwrites the stored value; `amountCents: null` clears it. */
  private async applyAngbao(guest: ITB_COUPLE_GUEST, body: CoupleAngbaoBody, by: string): Promise<ITB_COUPLE_GUEST> {
    const now = this.now();
    const columns: Partial<ITB_COUPLE_GUEST> =
      body.amountCents === null
        ? { angbao_amount_cents: null, angbao_method: null, angbao_recorded_by: null, angbao_recorded_dt: null }
        : {
            angbao_amount_cents: body.amountCents,
            angbao_method: (body.method ?? null) as AngbaoMethod | null,
            angbao_recorded_by: by,
            angbao_recorded_dt: now,
          };
    const [row] = await this.db.update<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, activeRow(guest.id), {
      ...columns,
      updated_dt: now,
    });
    return row;
  }

  private async buildReconciliation(wedding: ITB_COUPLE_WEDDING): Promise<CoupleReconciliationDto> {
    const [guests, tables] = await Promise.all([
      this.db.find<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, {
        wedding_id: wedding.id,
        record_status: RecordStatus.ACTIVE,
      }),
      this.guests.tableLookup(wedding.id),
    ]);
    return reconcileAngbao(guests, tables, parseJson<Partial<Record<CountedKey, number>>>(wedding.angbao_counted, {}));
  }

  private async unlockedWedding(userId: number, weddingUuid: string): Promise<ITB_COUPLE_WEDDING> {
    const wedding = await this.weddings.loadOwned(userId, weddingUuid);
    await this.weddings.requireBigDayPass(wedding.id);
    return wedding;
  }

  private async loadStation(weddingId: number | undefined, stationUuid: string): Promise<ITB_COUPLE_STATION> {
    const row = await this.db.findOne<ITB_COUPLE_STATION>(COUPLE_STATION_TABLE, {
      uuid: stationUuid,
      wedding_id: weddingId,
      record_status: RecordStatus.ACTIVE,
    });
    if (!row) throw new Exceptions.NotFound("Station not found");
    return row;
  }
}
