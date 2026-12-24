import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { ITB_GUESTBOOK_EVENT } from "../models/databases/tb_guestbook_event.js";
import { ITB_GUESTBOOK_GUEST } from "../models/databases/tb_guestbook_guest.js";
import { ITB_GUESTBOOK_MESSAGE } from "../models/databases/tb_guestbook_message.js";
import {
  GUESTBOOK_EVENT_TABLE,
  GUESTBOOK_GUEST_TABLE,
  GUESTBOOK_MESSAGE_TABLE,
  MAX_GUESTBOOKS_EVER_PER_USER,
  MAX_GUESTBOOKS_PER_USER,
} from "./Guestbook.constants.js";
import {
  createLock,
  guestbookLock,
  guestLock,
  joinLock,
  newSecret,
  toGuestDto,
  toStateDto,
  toWallMessageDto,
} from "./Guestbook.service.js";
import type { GuestbookRelay } from "./Guestbook.relay.js";
import {
  GuestbookAdminEventDto,
  GuestbookAdminGuestListDto,
  GuestbookAdminListDto,
  GuestbookAdminMessageDto,
  GuestbookAdminMessageListDto,
  GuestbookAdminSummaryDto,
  GuestbookDeletedDto,
  GuestbookEventBody,
  GuestbookUpdatedDto,
} from "./Guestbook.types.js";

const CSV_HEADER = ["Sent at (UTC)", "Table", "Nickname", "Message", "Private note", "Hidden"];
/** Excel needs the BOM to read UTF-8 (Chinese, emoji). */
const CSV_BOM = "\uFEFF";
/** Spreadsheet apps run a cell starting with one of these as a formula. */
const CSV_FORMULA_START = /^[=+\-@\t\r\n＝＋－＠]/;

export function toCsvCell(value: string | number): string {
  const text = String(value);
  const safe = CSV_FORMULA_START.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

/**
 * The owner's side. Every method takes the signed-in user's id and reaches a guestbook only through
 * `load`, so someone else's id (admins' included) is the same 404 as one that doesn't exist. Guest and
 * message ids are only looked up within that guestbook.
 */
export class GuestbookAdminService {
  constructor(
    private db: KnexSqlUtilities,
    private relay: GuestbookRelay,
  ) {}

  async list(userId: number): Promise<GuestbookAdminListDto> {
    const events = await this.db.find<ITB_GUESTBOOK_EVENT>(
      GUESTBOOK_EVENT_TABLE,
      { user_id: userId, record_status: RecordStatus.ACTIVE },
      { orderBy: "id" },
    );
    return {
      guestbooks: await Promise.all(events.map((event) => this.toSummaryDto(event))),
      maxGuestbooks: MAX_GUESTBOOKS_PER_USER,
    };
  }

  async get(userId: number, eventId: number): Promise<GuestbookAdminEventDto> {
    return this.toAdminDto(await this.load(userId, eventId));
  }

  async create(userId: number, body: GuestbookEventBody): Promise<GuestbookAdminEventDto> {
    const { title, tableCount } = body;
    if (title === undefined) throw new Exceptions.InvalidRequest("title", "mandatory");
    if (tableCount === undefined) throw new Exceptions.InvalidRequest("tableCount", "mandatory");
    return guestbookLock(createLock(userId), async () => {
      const count = (where: Partial<ITB_GUESTBOOK_EVENT>) =>
        this.db.count<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, where);
      if (
        (await count({ user_id: userId, record_status: RecordStatus.ACTIVE })) >= MAX_GUESTBOOKS_PER_USER ||
        (await count({ user_id: userId })) >= MAX_GUESTBOOKS_EVER_PER_USER
      ) {
        throw new Exceptions.InvalidRequest("guestbooks", "limit");
      }
      const row = await this.db.insert<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, {
        user_id: userId,
        title,
        table_count: tableCount,
        is_open: Number(body.isOpen ?? false),
        is_paused: Number(body.isPaused ?? false),
        join_token: newSecret(),
        wall_key: newSecret(),
        record_status: RecordStatus.ACTIVE,
        created_dt: Date.now(),
      });
      return this.toAdminDto(row);
    });
  }

  async update(userId: number, eventId: number, body: GuestbookEventBody): Promise<GuestbookAdminEventDto> {
    await this.load(userId, eventId);
    // The join lock: a join must not land on a table that is being removed.
    return guestbookLock(joinLock(eventId), async () => {
      const current = await this.load(userId, eventId);
      const changes: Partial<ITB_GUESTBOOK_EVENT> = {};
      if (body.title !== undefined) changes.title = body.title;
      if (body.tableCount !== undefined) {
        await this.assertTablesFit(eventId, body.tableCount);
        changes.table_count = body.tableCount;
      }
      if (body.isOpen !== undefined) changes.is_open = Number(body.isOpen);
      if (body.isPaused !== undefined) changes.is_paused = Number(body.isPaused);
      if (Object.keys(changes).length === 0) return this.toAdminDto(current);
      return this.updateEvent(current, changes);
    });
  }

  /** Soft delete: its links stop working at once and every open screen and phone is disconnected. */
  async remove(userId: number, eventId: number): Promise<GuestbookDeletedDto> {
    await this.load(userId, eventId);
    return guestbookLock(joinLock(eventId), async () => {
      await this.load(userId, eventId);
      await this.db.update<ITB_GUESTBOOK_EVENT>(
        GUESTBOOK_EVENT_TABLE,
        { id: eventId, user_id: userId, record_status: RecordStatus.ACTIVE },
        { record_status: RecordStatus.DELETED, updated_dt: Date.now() },
      );
      this.relay.closeRoom(eventId);
      return { deleted: true as const };
    });
  }

  async rotateJoinLink(userId: number, eventId: number): Promise<GuestbookAdminEventDto> {
    return this.updateEvent(await this.load(userId, eventId), { join_token: newSecret() });
  }

  async rotateWallKey(userId: number, eventId: number): Promise<GuestbookAdminEventDto> {
    const event = await this.updateEvent(await this.load(userId, eventId), { wall_key: newSecret() });
    this.relay.disconnectWalls(eventId);
    return event;
  }

  async listGuests(userId: number, eventId: number): Promise<GuestbookAdminGuestListDto> {
    const event = await this.load(userId, eventId);
    const [guests, messages] = [await this.activeGuests(event.id!), await this.activeMessages(event.id!)];
    return {
      guests: guests.map((guest) => ({
        ...toGuestDto(guest),
        messageCount: messages.filter((m) => m.guest_id === guest.id).length,
        createdAt: Number(guest.created_dt),
      })),
    };
  }

  async listMessages(userId: number, eventId: number): Promise<GuestbookAdminMessageListDto> {
    const event = await this.load(userId, eventId);
    const guests = new Map((await this.activeGuests(event.id!)).map((g) => [g.id!, g]));
    const messages = await this.activeMessages(event.id!);
    return {
      messages: messages.flatMap((m): GuestbookAdminMessageDto[] => {
        const guest = guests.get(m.guest_id);
        if (!guest) return [];
        return [
          {
            id: m.id!,
            guestId: m.guest_id,
            nickname: guest.nickname,
            tableNo: guest.table_no,
            publicText: m.public_text,
            privateText: m.private_text,
            isHidden: Boolean(m.is_hidden),
            createdAt: Number(m.created_dt),
          },
        ];
      }),
    };
  }

  /** Every message with its private note, for the couple. */
  async exportCsv(userId: number, eventId: number): Promise<string> {
    const { messages } = await this.listMessages(userId, eventId);
    const rows = messages.map((m) => [
      new Date(m.createdAt).toISOString(),
      m.tableNo,
      m.nickname,
      m.publicText ?? "",
      m.privateText ?? "",
      m.isHidden ? "yes" : "no",
    ]);
    return CSV_BOM + [CSV_HEADER, ...rows].map((row) => row.map(toCsvCell).join(",")).join("\r\n") + "\r\n";
  }

  async setHidden(userId: number, eventId: number, messageId: number, hidden: boolean): Promise<GuestbookUpdatedDto> {
    await this.load(userId, eventId);
    const message = await this.loadMessage(eventId, messageId);
    await this.db.update<ITB_GUESTBOOK_MESSAGE>(
      GUESTBOOK_MESSAGE_TABLE,
      { id: messageId, event_id: eventId, record_status: RecordStatus.ACTIVE },
      { is_hidden: Number(hidden), updated_dt: Date.now() },
    );
    if (hidden) this.relay.publish(eventId, { type: "message_removed", messageId });
    else if (message.public_text) {
      this.relay.publish(eventId, { type: "message_added", message: toWallMessageDto(message) });
    }
    return { updated: true };
  }

  async deleteMessage(userId: number, eventId: number, messageId: number): Promise<GuestbookDeletedDto> {
    await this.load(userId, eventId);
    await this.loadMessage(eventId, messageId);
    await this.db.update<ITB_GUESTBOOK_MESSAGE>(
      GUESTBOOK_MESSAGE_TABLE,
      { id: messageId, event_id: eventId, record_status: RecordStatus.ACTIVE },
      { record_status: RecordStatus.DELETED, updated_dt: Date.now() },
    );
    this.relay.publish(eventId, { type: "message_removed", messageId });
    return { deleted: true };
  }

  /** Removes the guest and their messages; their phone's session stops working. */
  async removeGuest(userId: number, eventId: number, guestId: number): Promise<GuestbookDeletedDto> {
    await this.load(userId, eventId);
    return guestbookLock(guestLock(guestId), async () => {
      const where = { id: guestId, event_id: eventId, record_status: RecordStatus.ACTIVE };
      const guest = await this.db.findOne<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, where, ["id"]);
      if (!guest) throw new Exceptions.NotFound("Guest not found");
      const deleted = { record_status: RecordStatus.DELETED, updated_dt: Date.now() };
      await this.db.update<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, where, deleted);
      await this.db.update<ITB_GUESTBOOK_MESSAGE>(
        GUESTBOOK_MESSAGE_TABLE,
        { guest_id: guestId, event_id: eventId, record_status: RecordStatus.ACTIVE },
        deleted,
      );
      this.relay.removeGuest(eventId, guestId);
      return { deleted: true as const };
    });
  }

  private async updateEvent(
    current: ITB_GUESTBOOK_EVENT,
    changes: Partial<ITB_GUESTBOOK_EVENT>,
  ): Promise<GuestbookAdminEventDto> {
    const data = { ...changes, updated_dt: Date.now() };
    await this.db.update<ITB_GUESTBOOK_EVENT>(
      GUESTBOOK_EVENT_TABLE,
      { id: current.id, user_id: current.user_id, record_status: RecordStatus.ACTIVE },
      data,
    );
    const updated = { ...current, ...data };
    this.relay.eventChanged(updated.id!, toStateDto(updated));
    return this.toAdminDto(updated);
  }

  private async assertTablesFit(eventId: number, tableCount: number): Promise<void> {
    const guests = await this.activeGuests(eventId);
    if (guests.some((g) => g.table_no > tableCount)) throw new Exceptions.InvalidRequest("tableCount", "limit");
  }

  /** The one way to a guestbook: it must be this user's and not deleted. */
  private async load(userId: number, eventId: number): Promise<ITB_GUESTBOOK_EVENT> {
    const event = await this.db.findOne<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, {
      id: eventId,
      user_id: userId,
      record_status: RecordStatus.ACTIVE,
    });
    if (!event) throw new Exceptions.NotFound("Guestbook not found");
    return event;
  }

  private async loadMessage(eventId: number, id: number): Promise<ITB_GUESTBOOK_MESSAGE> {
    const message = await this.db.findOne<ITB_GUESTBOOK_MESSAGE>(GUESTBOOK_MESSAGE_TABLE, {
      id,
      event_id: eventId,
      record_status: RecordStatus.ACTIVE,
    });
    if (!message) throw new Exceptions.NotFound("Message not found");
    return message;
  }
  private activeGuests(eventId: number): Promise<ITB_GUESTBOOK_GUEST[]> {
    return this.db.find<ITB_GUESTBOOK_GUEST>(
      GUESTBOOK_GUEST_TABLE,
      { event_id: eventId, record_status: RecordStatus.ACTIVE },
      { columns: ["id", "event_id", "nickname", "table_no", "avatar", "created_dt"], orderBy: "id" },
    );
  }

  private activeMessages(eventId: number): Promise<ITB_GUESTBOOK_MESSAGE[]> {
    return this.db.find<ITB_GUESTBOOK_MESSAGE>(
      GUESTBOOK_MESSAGE_TABLE,
      { event_id: eventId, record_status: RecordStatus.ACTIVE },
      { orderBy: "id" },
    );
  }

  private async toSummaryDto(event: ITB_GUESTBOOK_EVENT): Promise<GuestbookAdminSummaryDto> {
    const active = { event_id: event.id, record_status: RecordStatus.ACTIVE };
    return {
      id: event.id!,
      ...toStateDto(event),
      guestCount: await this.db.count<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, active),
      messageCount: await this.db.count<ITB_GUESTBOOK_MESSAGE>(GUESTBOOK_MESSAGE_TABLE, active),
      createdAt: Number(event.created_dt),
    };
  }

  private async toAdminDto(event: ITB_GUESTBOOK_EVENT): Promise<GuestbookAdminEventDto> {
    return { ...(await this.toSummaryDto(event)), joinToken: event.join_token, wallKey: event.wall_key };
  }
}
