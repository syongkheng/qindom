import crypto from "crypto";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { createKeyedLock } from "../utils/LockUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { ITB_GUESTBOOK_EVENT } from "../models/databases/tb_guestbook_event.js";
import { ITB_GUESTBOOK_GUEST } from "../models/databases/tb_guestbook_guest.js";
import { ITB_GUESTBOOK_MESSAGE } from "../models/databases/tb_guestbook_message.js";
import {
  ENTRANCE_TABLE_NO,
  GUESTBOOK_EVENT_TABLE,
  GUESTBOOK_GUEST_TABLE,
  GUESTBOOK_MESSAGE_TABLE,
  MAX_GUESTS_PER_TABLE,
  MAX_GUESTS_TOTAL,
  MAX_MESSAGES_PER_GUEST,
  SECRET_BYTES,
  seatOf,
  SECRET_PATTERN,
} from "./Guestbook.constants.js";
import type { GuestbookRelay } from "./Guestbook.relay.js";
import {
  GuestbookAvatar,
  GuestbookAvatarBody,
  GuestbookGuestDto,
  GuestbookJoinBody,
  GuestbookJoinedDto,
  GuestbookMeDto,
  GuestbookMessageBody,
  GuestbookOwnMessageDto,
  GuestbookPostedDto,
  GuestbookPublicEventDto,
  GuestbookStateDto,
  GuestbookWallDto,
  GuestbookWallMessageDto,
} from "./Guestbook.types.js";

const GUEST_COLUMNS = ["id", "event_id", "nickname", "table_no", "avatar"] as const;
/** Deliberately without `private_text`: nothing built from this can leak it. */
const WALL_MESSAGE_COLUMNS = ["id", "guest_id", "public_text", "created_dt"] as const;

export type GuestbookGuestRow = Pick<ITB_GUESTBOOK_GUEST, (typeof GUEST_COLUMNS)[number]>;

/** Check-then-insert must not interleave (single process), or two joins could both take the last seat. */
export const guestbookLock = createKeyedLock();
/** A guestbook's joins, table count changes and deletion happen one at a time. */
export const joinLock = (eventId: number) => `join:${eventId}`;
/** One account's creations happen one at a time, so the cap holds. */
export const createLock = (userId: number) => `create:${userId}`;
/** One guest's writes, and their removal, happen one at a time. */
export const guestLock = (guestId: number) => `guest:${guestId}`;

export const newSecret = () => crypto.randomBytes(SECRET_BYTES).toString("hex");

export const toStateDto = (event: ITB_GUESTBOOK_EVENT): GuestbookStateDto => ({
  title: event.title,
  tableCount: event.table_count,
  isOpen: Boolean(event.is_open),
  isPaused: Boolean(event.is_paused),
});

export const toGuestDto = (guest: GuestbookGuestRow): GuestbookGuestDto => ({
  id: guest.id!,
  nickname: guest.nickname,
  tableNo: guest.table_no,
  avatar: JSON.parse(guest.avatar) as GuestbookAvatar,
});

type OwnMessageRow = Pick<ITB_GUESTBOOK_MESSAGE, "id" | "public_text" | "private_text" | "created_dt">;

const toOwnMessageDto = (row: OwnMessageRow): GuestbookOwnMessageDto => ({
  id: row.id!,
  publicText: row.public_text,
  hasPrivateText: Boolean(row.private_text),
  createdAt: Number(row.created_dt),
});

/** Guest- and wall-facing side of the guestbook. */
export class GuestbookService {
  constructor(
    private db: KnexSqlUtilities,
    private relay: GuestbookRelay,
  ) {}

  async publicEvent(joinToken: unknown): Promise<GuestbookPublicEventDto> {
    const event = await this.eventByJoinToken(joinToken);
    const guests = await this.db.find<ITB_GUESTBOOK_GUEST>(
      GUESTBOOK_GUEST_TABLE,
      { event_id: event.id, record_status: RecordStatus.ACTIVE },
      { columns: ["table_no"] },
    );
    const counts = new Map<number, number>();
    for (const { table_no } of guests) counts.set(table_no, (counts.get(table_no) ?? 0) + 1);
    return {
      guestbookId: event.id!,
      ...toStateDto(event),
      maxGuestsPerTable: MAX_GUESTS_PER_TABLE,
      maxMessagesPerGuest: MAX_MESSAGES_PER_GUEST,
      fullTables: [...counts]
        .filter(([tableNo, count]) => tableNo !== ENTRANCE_TABLE_NO && count >= MAX_GUESTS_PER_TABLE)
        .map(([tableNo]) => tableNo)
        .sort((a, b) => a - b),
    };
  }

  /** A phone that already has a live session here gets it back (rescan, double tap) instead of a second avatar. */
  async join(joinToken: unknown, body: GuestbookJoinBody, existingToken?: string): Promise<GuestbookJoinedDto> {
    const { id } = await this.eventByJoinToken(joinToken);
    return guestbookLock(joinLock(id!), async () => {
      // read again inside the lock: the owner may have changed the tables, rotated the link or deleted it
      const event = await this.eventByJoinToken(joinToken);
      const existing = existingToken ? await this.findGuest(existingToken) : null;
      if (existing?.event_id === event.id) {
        return { guestToken: existingToken!, ...(await this.meOf(event, existing!)) };
      }

      if (!event.is_open) throw new Exceptions.GuestbookClosed();
      const active = { event_id: event.id, record_status: RecordStatus.ACTIVE };
      const total = await this.db.count<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, active);
      if (total >= MAX_GUESTS_TOTAL) throw new Exceptions.InvalidRequest("guests", "limit");
      const tableNo = await this.seatFor(event, body.tableNo);

      const guestToken = newSecret();
      const row = await this.db.insert<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, {
        event_id: event.id!,
        token_hash: sha256Hex(guestToken),
        nickname: body.nickname,
        table_no: tableNo,
        avatar: JSON.stringify(body.avatar),
        record_status: RecordStatus.ACTIVE,
        created_dt: Date.now(),
      });
      this.relay.publish(event.id!, { type: "guest_joined", guest: toGuestDto(row) });
      return { guestToken, ...(await this.meOf(event, row)) };
    });
  }

  /** The asked-for table, or the entrance when there is none or it is full. */
  private async seatFor(event: ITB_GUESTBOOK_EVENT, asked: number): Promise<number> {
    const tableNo = seatOf(asked, event.table_count);
    if (tableNo === ENTRANCE_TABLE_NO) return tableNo;
    const seated = await this.db.count<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, {
      event_id: event.id,
      record_status: RecordStatus.ACTIVE,
      table_no: tableNo,
    });
    return seated < MAX_GUESTS_PER_TABLE ? tableNo : ENTRANCE_TABLE_NO;
  }

  async me(token: string | undefined): Promise<GuestbookMeDto> {
    const { event, guest } = await this.session(token);
    return this.meOf(event, guest);
  }

  async updateAvatar(token: string | undefined, body: GuestbookAvatarBody): Promise<GuestbookMeDto> {
    const { event, guest } = await this.session(token);
    if (!event.is_open) throw new Exceptions.GuestbookClosed();
    return guestbookLock(guestLock(guest.id!), async () => {
      await this.assertStillHere(guest.id!);
      const avatar = JSON.stringify(body.avatar);
      await this.db.update<ITB_GUESTBOOK_GUEST>(
        GUESTBOOK_GUEST_TABLE,
        { id: guest.id, record_status: RecordStatus.ACTIVE },
        { avatar, updated_dt: Date.now() },
      );
      const updated = { ...guest, avatar };
      this.relay.publish(event.id!, { type: "guest_updated", guest: toGuestDto(updated) });
      return this.meOf(event, updated);
    });
  }

  async postMessage(token: string | undefined, body: GuestbookMessageBody): Promise<GuestbookPostedDto> {
    const { event, guest } = await this.session(token);
    if (!event.is_open) throw new Exceptions.GuestbookClosed();
    return guestbookLock(guestLock(guest.id!), async () => {
      await this.assertStillHere(guest.id!);
      const sent = await this.db.count<ITB_GUESTBOOK_MESSAGE>(GUESTBOOK_MESSAGE_TABLE, {
        guest_id: guest.id,
        record_status: RecordStatus.ACTIVE,
      });
      if (sent >= MAX_MESSAGES_PER_GUEST) throw new Exceptions.InvalidRequest("messages", "limit");

      const row = await this.db.insert<ITB_GUESTBOOK_MESSAGE>(GUESTBOOK_MESSAGE_TABLE, {
        event_id: event.id!,
        guest_id: guest.id!,
        public_text: body.publicText,
        private_text: body.privateText,
        is_hidden: 0,
        record_status: RecordStatus.ACTIVE,
        created_dt: Date.now(),
      });
      // A private-only submission has nothing for the wall.
      if (row.public_text) this.relay.publish(event.id!, { type: "message_added", message: toWallMessageDto(row) });
      return { message: toOwnMessageDto(row), messagesRemaining: MAX_MESSAGES_PER_GUEST - sent - 1 };
    });
  }

  /** The guest for a session token; null when unknown or removed. */
  async findGuest(token: string): Promise<GuestbookGuestRow | null> {
    if (!SECRET_PATTERN.test(token)) return null;
    const guest = await this.db.findOne<ITB_GUESTBOOK_GUEST>(
      GUESTBOOK_GUEST_TABLE,
      { token_hash: sha256Hex(token), record_status: RecordStatus.ACTIVE },
      GUEST_COLUMNS,
    );
    return guest ?? null;
  }

  /** WebSocket auth for a phone. Also syncs the relay's paused flag (it starts false after a restart). */
  async authenticateGuest(token: string): Promise<{ eventId: number; guestId: number } | null> {
    const guest = await this.findGuest(token);
    if (!guest) return null;
    const event = await this.activeEvent(guest.event_id);
    if (!event) return null;
    this.relay.setPaused(event.id!, Boolean(event.is_paused));
    return { eventId: event.id!, guestId: guest.id! };
  }

  async authenticateWall(wallKey: unknown): Promise<ITB_GUESTBOOK_EVENT | null> {
    if (typeof wallKey !== "string" || !SECRET_PATTERN.test(wallKey)) return null;
    const event = await this.db.findOne<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, {
      wall_key: wallKey,
      record_status: RecordStatus.ACTIVE,
    });
    if (!event) return null;
    this.relay.setPaused(event.id!, Boolean(event.is_paused));
    return event;
  }

  async wall(wallKey: unknown): Promise<GuestbookWallDto> {
    const event = await this.authenticateWall(wallKey);
    if (!event) throw new Exceptions.UnauthorizedAccess("Invalid wall key");
    return this.wallSnapshot(event);
  }

  async wallSnapshot(event: ITB_GUESTBOOK_EVENT): Promise<GuestbookWallDto> {
    const active = { event_id: event.id, record_status: RecordStatus.ACTIVE };
    const guests = await this.db.find<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, active, {
      columns: GUEST_COLUMNS,
      orderBy: "id",
    });
    const messages = await this.db.find<ITB_GUESTBOOK_MESSAGE>(
      GUESTBOOK_MESSAGE_TABLE,
      { ...active, is_hidden: 0 },
      { columns: WALL_MESSAGE_COLUMNS, orderBy: "id" },
    );
    const present = new Set(guests.map((g) => g.id));
    return {
      ...toStateDto(event),
      guests: guests.map(toGuestDto),
      messages: messages.filter((m) => m.public_text && present.has(m.guest_id)).map(toWallMessageDto),
    };
  }

  private async activeEvent(id: number): Promise<ITB_GUESTBOOK_EVENT | undefined> {
    return this.db.findOne<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, { id, record_status: RecordStatus.ACTIVE });
  }

  private async eventByJoinToken(joinToken: unknown): Promise<ITB_GUESTBOOK_EVENT> {
    const event =
      typeof joinToken === "string" && SECRET_PATTERN.test(joinToken)
        ? await this.db.findOne<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, {
            join_token: joinToken,
            record_status: RecordStatus.ACTIVE,
          })
        : undefined;
    if (!event) throw new Exceptions.NotFound("Guestbook not found");
    return event;
  }

  /** Checked inside the guest's lock: the owner may have removed them since the session was read. */
  private async assertStillHere(guestId: number): Promise<void> {
    const where = { id: guestId, record_status: RecordStatus.ACTIVE };
    const guest = await this.db.findOne<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, where, ["id"]);
    if (!guest) throw new Exceptions.UnauthorizedAccess("Guest session not found");
  }

  private async session(token: string | undefined) {
    const guest = token ? await this.findGuest(token) : null;
    const event = guest ? await this.activeEvent(guest.event_id) : undefined;
    if (!guest || !event) {
      throw new Exceptions.UnauthorizedAccess("Guest session not found");
    }
    return { event, guest };
  }

  private async meOf(event: ITB_GUESTBOOK_EVENT, guest: GuestbookGuestRow): Promise<GuestbookMeDto> {
    const rows = await this.db.find<ITB_GUESTBOOK_MESSAGE>(
      GUESTBOOK_MESSAGE_TABLE,
      { guest_id: guest.id, record_status: RecordStatus.ACTIVE },
      { columns: ["id", "public_text", "private_text", "created_dt"], orderBy: "id" },
    );
    return {
      guestbookId: event.id!,
      guest: toGuestDto(guest),
      event: toStateDto(event),
      messages: rows.map(toOwnMessageDto),
      messagesRemaining: Math.max(0, MAX_MESSAGES_PER_GUEST - rows.length),
    };
  }
}

export function toWallMessageDto(
  row: Pick<ITB_GUESTBOOK_MESSAGE, (typeof WALL_MESSAGE_COLUMNS)[number]>,
): GuestbookWallMessageDto {
  return { id: row.id!, guestId: row.guest_id, publicText: row.public_text!, createdAt: Number(row.created_dt) };
}
