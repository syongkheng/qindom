import crypto from "crypto";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { ITB_COUPLE_GUEST } from "../models/databases/tb_couple_guest.js";
import { ITB_COUPLE_TABLE } from "../models/databases/tb_couple_table.js";
import { ITB_COUPLE_WEDDING } from "../models/databases/tb_couple_wedding.js";
import { ITB_COUPLE_RSVP_SUBMISSION } from "../models/databases/tb_couple_rsvp_submission.js";
import {
  CODE_GENERATION_ATTEMPTS,
  COUPLE_GUEST_TABLE,
  COUPLE_RSVP_SUBMISSION_TABLE,
  COUPLE_TABLE_TABLE,
  INVITE_CODE_LENGTH,
  MAX_GUESTS_PER_WEDDING,
} from "./Couple.constants.js";
import {
  AngbaoMethod,
  CoupleCountDto,
  CoupleDeletedDto,
  CoupleGuestBody,
  CoupleGuestDto,
  CoupleGuestImportDto,
  CoupleGuestListDto,
  CoupleGuestSummaryDto,
  CoupleGuestUpdateBody,
  CoupleInviteDto,
  CoupleRsvpBody,
  CoupleRsvpSubmittedDto,
  CouplePassDto,
  DietaryTag,
  GuestSide,
  GuestSource,
  GuestStatus,
} from "./Couple.types.js";
import {
  affectedRows,
  duplicateKeyName,
  ANONYMOUS_GUEST,
  parseJson,
  parseRsvpSettings,
  parseSeatingSettings,
  partyHeadcount,
  randomCode,
  toNumberOrNull,
} from "./Couple.utilities.js";
import { CoupleWeddingService, isRsvpOpen } from "./CoupleWedding.service.js";

const PHONE_KEY = "uq_couple_guest_phone_active";
const INVITE_CODE_KEY = "uq_couple_guest_invite_code";
const UNSET_SIDE_KEY = "unset";
const RSVP_ATTEMPTS = 2;

type TableLabel = Pick<ITB_COUPLE_TABLE, "id" | "uuid" | "label" | "name">;

/** A map of internal table id → its public id and labels (one query per request, never per guest). */
export type TableLookup = Map<number, TableLabel>;

export function toGuestDto(row: ITB_COUPLE_GUEST, tables: TableLookup, rsvpCount: number): CoupleGuestDto {
  return {
    id: row.uuid,
    inviteCode: row.invite_code,
    name: row.name,
    partyNames: parseJson<string[]>(row.party_names, []),
    email: row.email,
    phone: row.phone,
    side: row.side as GuestSide | null,
    groupName: row.group_name,
    status: row.status as GuestStatus,
    invitedSeats: row.invited_seats,
    attendingCount: row.attending_count,
    babyChairs: row.baby_chairs,
    dietaryTags: parseJson<DietaryTag[]>(row.dietary_tags, []),
    dietaryNotes: row.dietary_notes,
    customAnswer: row.custom_answer,
    message: row.message,
    source: row.source as GuestSource,
    tableId: row.table_id === null ? null : (tables.get(row.table_id)?.uuid ?? null),
    respondedAt: toNumberOrNull(row.responded_dt),
    rsvpCount,
    checkedInAt: toNumberOrNull(row.checked_in_dt),
    checkedInCount: row.checked_in_count,
    checkedInBy: row.checked_in_by,
    angbaoAmountCents: row.angbao_amount_cents,
    angbaoMethod: row.angbao_method as AngbaoMethod | null,
    angbaoRecordedBy: row.angbao_recorded_by,
    angbaoRecordedAt: toNumberOrNull(row.angbao_recorded_dt),
    createdAt: Number(row.created_dt),
    updatedAt: toNumberOrNull(row.updated_dt),
  };
}

const addCount = (map: Map<string, CoupleCountDto>, key: string, people: number) => {
  const entry = map.get(key) ?? { key, parties: 0, people: 0 };
  entry.parties += 1;
  entry.people += people;
  map.set(key, entry);
};

/** Pure summary of a wedding's guests (§5.3). `checkInUnlocked` false zeroes the check-in block. */
export function summariseGuests(
  guests: ITB_COUPLE_GUEST[],
  tables: ITB_COUPLE_TABLE[],
  babyChairTakesSeat: boolean,
  checkInUnlocked: boolean,
): CoupleGuestSummaryDto {
  const summary: CoupleGuestSummaryDto = {
    parties: { total: guests.length, attending: 0, declined: 0, pending: 0 },
    people: { attending: 0, pending: 0, invited: 0 },
    babyChairs: 0,
    responseRate: null,
    dietary: [],
    bySide: [],
    seating: { tableCount: tables.length, totalSeats: 0, seatedPeople: 0, unseatedAttendingPeople: 0 },
    checkIn: { arrivedPeople: 0, arrivedParties: 0, expectedPeople: 0 },
  };
  summary.seating.totalSeats = tables.reduce((sum, t) => sum + t.capacity, 0);
  const dietary = new Map<string, CoupleCountDto>();
  const bySide = new Map<string, CoupleCountDto>();

  for (const g of guests) {
    const headcount = partyHeadcount(g);
    if (g.status === GuestStatus.DECLINED) {
      summary.parties.declined += 1;
      continue;
    }
    addCount(bySide, g.side ?? UNSET_SIDE_KEY, headcount);
    const seatsTaken = headcount + (babyChairTakesSeat ? g.baby_chairs : 0);
    if (g.table_id !== null) summary.seating.seatedPeople += seatsTaken;

    if (g.status === GuestStatus.ATTENDING) {
      summary.parties.attending += 1;
      summary.people.attending += headcount;
      summary.babyChairs += g.baby_chairs;
      for (const tag of parseJson<string[]>(g.dietary_tags, [])) addCount(dietary, tag, headcount);
      if (g.table_id === null) summary.seating.unseatedAttendingPeople += headcount;
    } else {
      summary.parties.pending += 1;
      summary.people.pending += g.invited_seats;
    }
    summary.people.invited += g.invited_seats;
  }

  const responded = summary.parties.attending + summary.parties.declined;
  summary.responseRate = guests.length === 0 ? null : responded / guests.length;
  summary.dietary = [...dietary.values()].sort((a, b) => b.parties - a.parties || a.key.localeCompare(b.key));
  summary.bySide = [...bySide.values()].sort((a, b) => a.key.localeCompare(b.key));

  if (checkInUnlocked) {
    for (const g of guests) {
      if (g.status === GuestStatus.DECLINED) continue;
      summary.checkIn.expectedPeople += partyHeadcount(g);
      if (g.checked_in_dt !== null) {
        summary.checkIn.arrivedParties += 1;
        summary.checkIn.arrivedPeople += g.checked_in_count ?? partyHeadcount(g);
      }
    }
  }
  return summary;
}

/** The columns a new guest row needs; every optional column has an explicit default. */
function newGuestRow(
  weddingId: number | undefined,
  input: CoupleGuestBody,
  source: GuestSource,
  inviteCode: string,
  now: number,
): ITB_COUPLE_GUEST {
  const isWalkIn = source === GuestSource.WALK_IN;
  const status = isWalkIn ? GuestStatus.ATTENDING : (input.status ?? GuestStatus.PENDING);
  const invitedSeats = input.invitedSeats ?? 1;
  const attendingCount = status === GuestStatus.ATTENDING ? (input.attendingCount ?? invitedSeats) : null;
  return {
    uuid: crypto.randomUUID(),
    wedding_id: weddingId as number,
    invite_code: inviteCode,
    name: input.name,
    party_names: JSON.stringify(input.partyNames ?? []),
    email: input.email ?? null,
    phone: input.phone ?? null,
    side: input.side ?? null,
    group_name: input.groupName ?? null,
    status,
    invited_seats: invitedSeats,
    attending_count: attendingCount,
    baby_chairs: input.babyChairs ?? 0,
    dietary_tags: JSON.stringify(input.dietaryTags ?? []),
    dietary_notes: input.dietaryNotes ?? null,
    custom_answer: null,
    message: null,
    source,
    table_id: null,
    responded_dt: status === GuestStatus.PENDING ? null : now,
    checked_in_dt: null,
    checked_in_count: null,
    checked_in_by: null,
    angbao_amount_cents: null,
    angbao_method: null,
    angbao_recorded_by: null,
    angbao_recorded_dt: null,
    record_status: RecordStatus.ACTIVE,
    created_dt: now,
    updated_dt: null,
  };
}

/** Guest parties, the public RSVP and invite/pass lookups. Owns `tb_couple_guest` and `tb_couple_rsvp_submission`. */
export class CoupleGuestService {
  constructor(
    private db: KnexSqlUtilities,
    private weddings: CoupleWeddingService,
    private now: () => number = Date.now,
    private newInviteCode: () => string = () => randomCode(INVITE_CODE_LENGTH),
  ) {}

  // ── Lookups ───────────────────────────────────────────────────────────────

  async tableLookup(weddingId: number | undefined): Promise<TableLookup> {
    const tables = await this.db.find<ITB_COUPLE_TABLE>(COUPLE_TABLE_TABLE, {
      wedding_id: weddingId,
      record_status: RecordStatus.ACTIVE,
    });
    return new Map(tables.map((t) => [t.id as number, t]));
  }

  /** guest id → number of public submissions (one grouped query for the whole wedding). */
  async submissionCounts(weddingId: number | undefined): Promise<Map<number, number>> {
    const rows = await this.db.raw<{ guest_id: number; submissions: number | string }[]>(
      `SELECT guest_id, COUNT(*) AS submissions FROM ${COUPLE_RSVP_SUBMISSION_TABLE} WHERE wedding_id = ? GROUP BY guest_id`,
      [weddingId],
    );
    return new Map(rows.map((r) => [Number(r.guest_id), Number(r.submissions)]));
  }

  /** One active guest of this wedding by public id, else 404. */
  async loadGuest(weddingId: number | undefined, guestUuid: string): Promise<ITB_COUPLE_GUEST> {
    const row = await this.db.findOne<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, {
      uuid: guestUuid,
      wedding_id: weddingId,
      record_status: RecordStatus.ACTIVE,
    });
    if (!row) throw new Exceptions.NotFound("Guest not found");
    return row;
  }

  /** A guest as the dashboard sees it (the one DTO every guest write answers with). */
  async toDto(row: ITB_COUPLE_GUEST): Promise<CoupleGuestDto> {
    const [tables, counts] = await Promise.all([
      this.tableLookup(row.wedding_id),
      this.submissionCounts(row.wedding_id),
    ]);
    return toGuestDto(row, tables, counts.get(row.id as number) ?? 0);
  }

  async list(userId: number, weddingUuid: string): Promise<CoupleGuestListDto> {
    const wedding = await this.weddings.loadOwned(userId, weddingUuid);
    const [rows, tables, counts] = await Promise.all([
      this.db.find<ITB_COUPLE_GUEST>(
        COUPLE_GUEST_TABLE,
        { wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
        { orderBy: "name" },
      ),
      this.tableLookup(wedding.id),
      this.submissionCounts(wedding.id),
    ]);
    const guests = rows.map((row) => toGuestDto(row, tables, counts.get(row.id as number) ?? 0));
    return { guests, count: guests.length };
  }

  async summary(userId: number, weddingUuid: string): Promise<CoupleGuestSummaryDto> {
    const wedding = await this.weddings.loadOwned(userId, weddingUuid);
    const [guests, tables, entitlements] = await Promise.all([
      this.db.find<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, {
        wedding_id: wedding.id,
        record_status: RecordStatus.ACTIVE,
      }),
      this.db.find<ITB_COUPLE_TABLE>(COUPLE_TABLE_TABLE, {
        wedding_id: wedding.id,
        record_status: RecordStatus.ACTIVE,
      }),
      this.weddings.entitlements(wedding.id),
    ]);
    const { babyChairTakesSeat } = parseSeatingSettings(wedding.seating_settings);
    return summariseGuests(guests, tables, babyChairTakesSeat, entitlements.bigDayPass);
  }

  // ── Couple-side writes ────────────────────────────────────────────────────

  async create(userId: number, weddingUuid: string, body: CoupleGuestBody): Promise<CoupleGuestDto> {
    const wedding = await this.weddings.loadOwned(userId, weddingUuid);
    if (body.isWalkIn) await this.weddings.requireBigDayPass(wedding.id);
    await this.assertRoomForGuests(wedding.id, 1);
    if (body.phone) await this.assertPhoneFree(wedding.id, body.phone, undefined);
    const source = body.isWalkIn ? GuestSource.WALK_IN : GuestSource.MANUAL;
    const row = await this.insertGuest(wedding.id, body, source);
    return this.toDto(row);
  }

  /** Whole file or nothing was already decided by the validator; phones already on the list are skipped. */
  async importGuests(userId: number, weddingUuid: string, guests: CoupleGuestBody[]): Promise<CoupleGuestImportDto> {
    const wedding = await this.weddings.loadOwned(userId, weddingUuid);
    const existing = await this.db.find<ITB_COUPLE_GUEST>(
      COUPLE_GUEST_TABLE,
      { wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
      { columns: ["phone"] },
    );
    const usedPhones = new Set(existing.map((g) => g.phone).filter((p): p is string => p !== null));
    const skippedRows: number[] = [];
    const toCreate: CoupleGuestBody[] = [];
    guests.forEach((guest, i) => {
      if (guest.phone && usedPhones.has(guest.phone)) skippedRows.push(i);
      else toCreate.push(guest);
    });
    if (existing.length + toCreate.length > MAX_GUESTS_PER_WEDDING)
      throw new Exceptions.InvalidRequest("guests", "limit");

    // All or nothing: a DB failure part-way (or two rows sharing a phone) leaves no partial import.
    await this.db.transaction(async (trx) => {
      const tx = new CoupleGuestService(trx, this.weddings, this.now, this.newInviteCode);
      for (const guest of toCreate) await tx.insertGuest(wedding.id, guest, GuestSource.IMPORT);
    });
    return { created: toCreate.length, skipped: skippedRows.length, skippedRows };
  }

  async update(
    userId: number,
    weddingUuid: string,
    guestUuid: string,
    body: CoupleGuestUpdateBody,
  ): Promise<CoupleGuestDto> {
    const wedding = await this.weddings.loadOwned(userId, weddingUuid);
    const row = await this.loadGuest(wedding.id, guestUuid);
    const columns: Partial<ITB_COUPLE_GUEST> = {};
    const now = this.now();

    const status = body.status ?? (row.status as GuestStatus);
    const invitedSeats = body.invitedSeats ?? row.invited_seats;
    let attendingCount: number | null = null;
    if (status === GuestStatus.ATTENDING) {
      attendingCount = body.attendingCount !== undefined ? body.attendingCount : row.attending_count;
      attendingCount ??= invitedSeats;
      if (attendingCount > invitedSeats) throw new Exceptions.InvalidRequest("attendingCount", "format");
    }

    if (body.name !== undefined) columns.name = body.name;
    if (body.partyNames !== undefined) columns.party_names = JSON.stringify(body.partyNames);
    if (body.email !== undefined) columns.email = body.email;
    if (body.phone !== undefined) {
      if (body.phone !== null && body.phone !== row.phone) await this.assertPhoneFree(wedding.id, body.phone, row.id);
      columns.phone = body.phone;
    }
    if (body.side !== undefined) columns.side = body.side;
    if (body.groupName !== undefined) columns.group_name = body.groupName;
    if (body.babyChairs !== undefined) columns.baby_chairs = body.babyChairs;
    if (body.dietaryTags !== undefined) columns.dietary_tags = JSON.stringify(body.dietaryTags);
    if (body.dietaryNotes !== undefined) columns.dietary_notes = body.dietaryNotes;
    columns.status = status;
    columns.invited_seats = invitedSeats;
    columns.attending_count = attendingCount;
    if (status !== GuestStatus.PENDING && row.responded_dt === null) columns.responded_dt = now;

    const unseat = status === GuestStatus.DECLINED && row.table_id !== null;
    if (unseat) columns.table_id = null;

    await this.db.update<ITB_COUPLE_GUEST>(
      COUPLE_GUEST_TABLE,
      { id: row.id, wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
      { ...columns, updated_dt: now },
    );
    if (unseat) await this.weddings.bumpSeatingVersion(wedding.id);
    return this.toDto(await this.loadGuest(wedding.id, guestUuid));
  }

  /** Soft-deletes the guest and overwrites everything that identifies them (`ANONYMOUS_GUEST`). */
  async delete(userId: number, weddingUuid: string, guestUuid: string): Promise<CoupleDeletedDto> {
    const wedding = await this.weddings.loadOwned(userId, weddingUuid);
    const row = await this.loadGuest(wedding.id, guestUuid);
    await this.db.update<ITB_COUPLE_GUEST>(
      COUPLE_GUEST_TABLE,
      { id: row.id, wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
      { ...ANONYMOUS_GUEST, record_status: RecordStatus.DELETED, table_id: null, updated_dt: this.now() },
    );
    if (row.table_id !== null) await this.weddings.bumpSeatingVersion(wedding.id);
    return { deleted: 1 };
  }

  /** As `delete`, for many. Every id must be a guest of this wedding (else 403, nothing written). */
  async bulkDelete(userId: number, weddingUuid: string, guestUuids: string[]): Promise<CoupleDeletedDto> {
    const wedding = await this.weddings.loadOwned(userId, weddingUuid);
    const rows = await this.db.find<ITB_COUPLE_GUEST>(
      COUPLE_GUEST_TABLE,
      { wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
      { columns: ["id", "uuid", "table_id"] },
    );
    const byUuid = new Map(rows.map((r) => [r.uuid, r]));
    const targets = guestUuids.map((uuid) => byUuid.get(uuid));
    if (targets.some((t) => !t)) throw new Exceptions.ForbiddenAccess("Forbidden");

    const ids = targets.map((t) => (t as ITB_COUPLE_GUEST).id);
    const placeholders = ids.map(() => "?").join(", ");
    const wipe = Object.entries(ANONYMOUS_GUEST);
    const result = await this.db.raw(
      `UPDATE ${COUPLE_GUEST_TABLE} SET record_status = ?, table_id = NULL, updated_dt = ?,
          ${wipe.map(([column]) => `${column} = ?`).join(", ")}
        WHERE wedding_id = ? AND record_status = ? AND id IN (${placeholders})`,
      [RecordStatus.DELETED, this.now(), ...wipe.map(([, value]) => value), wedding.id, RecordStatus.ACTIVE, ...ids],
    );
    if (targets.some((t) => (t as ITB_COUPLE_GUEST).table_id !== null)) {
      await this.weddings.bumpSeatingVersion(wedding.id);
    }
    return { deleted: affectedRows(result) };
  }

  // ── Public site ───────────────────────────────────────────────────────────

  /** Pre-fill for a personal RSVP link (`?i=`). No contact details. 404 for an unknown code or another wedding's. */
  async invite(slug: string | null, code: string | null): Promise<CoupleInviteDto> {
    const wedding = await this.weddings.loadPublished(slug);
    const guest = code
      ? await this.db.findOne<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, {
          wedding_id: wedding.id,
          invite_code: code,
          record_status: RecordStatus.ACTIVE,
        })
      : undefined;
    if (!guest) throw new Exceptions.NotFound("Invite not found");
    return {
      name: guest.name,
      partyNames: parseJson<string[]>(guest.party_names, []),
      invitedSeats: guest.invited_seats,
      status: guest.status as GuestStatus,
      attendingCount: guest.attending_count,
      babyChairs: guest.baby_chairs,
      dietaryTags: parseJson<DietaryTag[]>(guest.dietary_tags, []),
    };
  }

  /** The check-in pass behind an attending RSVP (Big Day Pass). 404 unless attending and unlocked. */
  async pass(slug: string | null, code: string | null): Promise<CouplePassDto> {
    const wedding = await this.weddings.loadPublished(slug);
    const guest = code
      ? await this.db.findOne<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, {
          wedding_id: wedding.id,
          invite_code: code,
          record_status: RecordStatus.ACTIVE,
        })
      : undefined;
    const unlocked = (await this.weddings.entitlements(wedding.id)).bigDayPass;
    if (!guest || !unlocked || guest.status !== GuestStatus.ATTENDING) throw new Exceptions.NotFound("Pass not found");
    const table =
      guest.table_id === null
        ? undefined
        : await this.db.findOne<ITB_COUPLE_TABLE>(COUPLE_TABLE_TABLE, {
            id: guest.table_id,
            record_status: RecordStatus.ACTIVE,
          });
    return {
      name: guest.name,
      attendingCount: guest.attending_count ?? guest.invited_seats,
      tableLabel: table?.label ?? null,
      tableName: table?.name ?? null,
      eventStartAt: toNumberOrNull(wedding.event_start_dt),
      venueName: wedding.venue_name,
      code: guest.invite_code,
    };
  }

  /**
   * A public RSVP. Identity: the invite code (updates that party in place), else the normalised phone
   * (update in place, or a new guest). A reply can be overwritten by anyone holding the code or phone: no PIN,
   * deliberate (G4); every submission is logged, so the couple can see a changed reply (`rsvpCount`).
   * The response never says whether the phone was already on the list.
   */
  async submitRsvp(slug: string | null, body: CoupleRsvpBody): Promise<CoupleRsvpSubmittedDto> {
    // Honeypot: look like a success, store nothing.
    if (body.website) {
      const status = body.attending ? GuestStatus.ATTENDING : GuestStatus.DECLINED;
      return {
        received: true,
        status,
        attendingCount: body.attending ? (body.attendingCount ?? null) : null,
        passCode: null,
      };
    }
    const wedding = await this.weddings.loadPublished(slug);
    if (!isRsvpOpen(wedding, this.now())) throw new Exceptions.RsvpClosed();

    for (let attempt = 1; ; attempt++) {
      try {
        return await this.applyRsvp(wedding, body);
      } catch (err) {
        // Two first-time replies from one phone raced: the loser retries as an update.
        if (attempt >= RSVP_ATTEMPTS || duplicateKeyName(err) !== PHONE_KEY) throw err;
      }
    }
  }

  private async applyRsvp(wedding: ITB_COUPLE_WEDDING, body: CoupleRsvpBody): Promise<CoupleRsvpSubmittedDto> {
    const now = this.now();
    const guest = await this.findRsvpGuest(wedding, body);
    const attending = body.attending;
    const count = attending ? (body.attendingCount as number) : null;

    const allowedSeats = body.inviteCode
      ? (guest as ITB_COUPLE_GUEST).invited_seats
      : Math.max(wedding.max_party_size, guest?.invited_seats ?? 0);
    if (count !== null && count > allowedSeats) throw new Exceptions.InvalidRequest("attendingCount", "format");

    const settings = parseRsvpSettings(wedding.rsvp_settings);
    const status = attending ? GuestStatus.ATTENDING : GuestStatus.DECLINED;
    const common = {
      status,
      attending_count: count,
      baby_chairs: attending ? (body.babyChairs ?? 0) : 0,
      message: body.message ?? null,
      responded_dt: now,
    };
    const answers = {
      ...(body.partyNames?.length ? { party_names: JSON.stringify(body.partyNames) } : {}),
      ...(settings.askDietary
        ? { dietary_tags: JSON.stringify(body.dietaryTags ?? []), dietary_notes: body.dietaryNotes ?? null }
        : {}),
      ...(settings.customQuestion ? { custom_answer: body.customAnswer ?? null } : {}),
      ...(body.email ? { email: body.email } : {}),
    };

    let target: ITB_COUPLE_GUEST;
    let wasUpdate = false;
    if (guest) {
      wasUpdate = guest.responded_dt !== null;
      const columns: Partial<ITB_COUPLE_GUEST> = {
        ...common,
        ...answers,
        invited_seats: count === null ? guest.invited_seats : Math.max(guest.invited_seats, count),
        updated_dt: now,
      };
      if (settings.askSide && body.side && !guest.side) columns.side = body.side;
      // An invite RSVP may add a phone; one already held by another guest is ignored (never revealed).
      if (body.phone && !guest.phone && !(await this.phoneTaken(wedding.id, body.phone))) columns.phone = body.phone;
      const unseat = status === GuestStatus.DECLINED && guest.table_id !== null;
      if (unseat) columns.table_id = null;
      await this.db.update<ITB_COUPLE_GUEST>(
        COUPLE_GUEST_TABLE,
        { id: guest.id, wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
        columns,
      );
      if (unseat) await this.weddings.bumpSeatingVersion(wedding.id);
      target = { ...guest, ...columns } as ITB_COUPLE_GUEST;
    } else {
      await this.assertRoomForGuests(wedding.id, 1);
      const row = newGuestRow(
        wedding.id,
        {
          name: body.name,
          phone: body.phone,
          email: body.email,
          side: settings.askSide ? body.side : null,
          status,
          invitedSeats: count ?? 1,
          attendingCount: count,
        },
        GuestSource.RSVP,
        await this.freeInviteCode(),
        now,
      );
      target = await this.db.insert<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, { ...row, ...common, ...answers });
    }

    await this.db.insert<ITB_COUPLE_RSVP_SUBMISSION>(COUPLE_RSVP_SUBMISSION_TABLE, {
      wedding_id: wedding.id,
      guest_id: target.id,
      attending: attending ? 1 : 0,
      attending_count: count,
      was_update: wasUpdate ? 1 : 0,
      created_dt: now,
    });

    const bigDayPass = attending && (await this.weddings.entitlements(wedding.id)).bigDayPass;
    return { received: true, status, attendingCount: count, passCode: bigDayPass ? target.invite_code : null };
  }

  /** The party a reply belongs to: by invite code (404 if it isn't this wedding's), else by phone (maybe none). */
  private async findRsvpGuest(
    wedding: ITB_COUPLE_WEDDING,
    body: CoupleRsvpBody,
  ): Promise<ITB_COUPLE_GUEST | undefined> {
    const scope = { wedding_id: wedding.id, record_status: RecordStatus.ACTIVE };
    if (body.inviteCode) {
      const guest = await this.db.findOne<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, {
        ...scope,
        invite_code: body.inviteCode,
      });
      if (!guest) throw new Exceptions.NotFound("Invite not found");
      return guest;
    }
    return this.db.findOne<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, { ...scope, phone: body.phone ?? undefined });
  }

  // ── Shared by the usher-station walk-in (CoupleBigDay.service) ────────────

  /** Inserts a guest with a fresh invite code, retrying on the (astronomically rare) code collision. */
  async insertGuest(
    weddingId: number | undefined,
    input: CoupleGuestBody,
    source: GuestSource,
  ): Promise<ITB_COUPLE_GUEST> {
    for (let attempt = 1; ; attempt++) {
      const row = newGuestRow(weddingId, input, source, await this.freeInviteCode(), this.now());
      try {
        return await this.db.insert<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, row);
      } catch (err) {
        const key = duplicateKeyName(err);
        if (key === PHONE_KEY) throw new Exceptions.InvalidRequest("phone", "format");
        if (key !== INVITE_CODE_KEY || attempt >= CODE_GENERATION_ATTEMPTS) throw err;
      }
    }
  }

  async assertRoomForGuests(weddingId: number | undefined, adding: number): Promise<void> {
    const count = await this.db.count<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, {
      wedding_id: weddingId,
      record_status: RecordStatus.ACTIVE,
    });
    if (count + adding > MAX_GUESTS_PER_WEDDING) throw new Exceptions.InvalidRequest("guests", "limit");
  }

  private async phoneTaken(weddingId: number | undefined, phone: string): Promise<boolean> {
    const other = await this.db.findOne<ITB_COUPLE_GUEST>(
      COUPLE_GUEST_TABLE,
      { wedding_id: weddingId, phone, record_status: RecordStatus.ACTIVE },
      ["id"],
    );
    return !!other;
  }

  /** A duplicate phone on the list is a 400 on the phone field (never reached by the public RSVP). */
  private async assertPhoneFree(
    weddingId: number | undefined,
    phone: string,
    exceptId: number | undefined,
  ): Promise<void> {
    const other = await this.db.findOne<ITB_COUPLE_GUEST>(
      COUPLE_GUEST_TABLE,
      { wedding_id: weddingId, phone, record_status: RecordStatus.ACTIVE },
      ["id"],
    );
    if (other && other.id !== exceptId) throw new Exceptions.InvalidRequest("phone", "format");
  }

  private async freeInviteCode(): Promise<string> {
    for (let attempt = 0; attempt < CODE_GENERATION_ATTEMPTS; attempt++) {
      const code = this.newInviteCode();
      const taken = await this.db.findOne<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, { invite_code: code }, ["id"]);
      if (!taken) return code;
    }
    throw new Exceptions.EntityCreation("guest");
  }
}
