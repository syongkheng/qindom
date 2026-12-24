import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { ITB_GUESTBOOK_EVENT } from "../models/databases/tb_guestbook_event.js";
import { ITB_GUESTBOOK_GUEST } from "../models/databases/tb_guestbook_guest.js";
import { ITB_GUESTBOOK_MESSAGE } from "../models/databases/tb_guestbook_message.js";
import { GUESTBOOK_EVENT_TABLE, GUESTBOOK_GUEST_TABLE, GUESTBOOK_MESSAGE_TABLE } from "./Guestbook.constants.js";
import {
  guestbookLock,
  guestLock,
  JOIN_LOCK,
  newSecret,
  toGuestDto,
  toStateDto,
  toWallMessageDto,
} from "./Guestbook.service.js";
import type { GuestbookRelay } from "./Guestbook.relay.js";
import {
  GuestbookAdminEventDto,
  GuestbookAdminEventResultDto,
  GuestbookAdminGuestListDto,
  GuestbookAdminMessageDto,
  GuestbookAdminMessageListDto,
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

/** The organiser's side of the one guestbook. */
export class GuestbookAdminService {
  constructor(
    private db: KnexSqlUtilities,
    private relay: GuestbookRelay,
  ) {}

  async getEvent(): Promise<GuestbookAdminEventResultDto> {
    const event = await this.findEvent();
    return { event: event ? await this.toAdminDto(event) : null };
  }

  /** Creates the guestbook on the first save, updates it afterwards. */
  async saveEvent(body: GuestbookEventBody): Promise<GuestbookAdminEventDto> {
    // The join lock: a join must not land on a table that is being removed.
    return guestbookLock(JOIN_LOCK, async () => {
      const current = await this.findEvent();
      if (!current) return this.createEvent(body);

      const changes: Partial<ITB_GUESTBOOK_EVENT> = {};
      if (body.title !== undefined) changes.title = body.title;
      if (body.tableCount !== undefined) {
        await this.assertTablesFit(current.id!, body.tableCount);
        changes.table_count = body.tableCount;
      }
      if (body.isOpen !== undefined) changes.is_open = Number(body.isOpen);
      if (body.isPaused !== undefined) changes.is_paused = Number(body.isPaused);
      if (Object.keys(changes).length === 0) return this.toAdminDto(current);
      return this.updateEvent(current, changes);
    });
  }

  async rotateJoinLink(): Promise<GuestbookAdminEventDto> {
    return this.updateEvent(await this.loadEvent(), { join_token: newSecret() });
  }

  async rotateWallKey(): Promise<GuestbookAdminEventDto> {
    const event = await this.updateEvent(await this.loadEvent(), { wall_key: newSecret() });
    this.relay.disconnectWalls();
    return event;
  }

  async listGuests(): Promise<GuestbookAdminGuestListDto> {
    const event = await this.loadEvent();
    const [guests, messages] = [await this.activeGuests(event.id!), await this.activeMessages(event.id!)];
    return {
      guests: guests.map((guest) => ({
        ...toGuestDto(guest),
        messageCount: messages.filter((m) => m.guest_id === guest.id).length,
        createdAt: Number(guest.created_dt),
      })),
    };
  }

  async listMessages(): Promise<GuestbookAdminMessageListDto> {
    const event = await this.loadEvent();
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
  async exportCsv(): Promise<string> {
    const { messages } = await this.listMessages();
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

  async setHidden(messageId: number, hidden: boolean): Promise<GuestbookUpdatedDto> {
    const message = await this.loadMessage(messageId);
    await this.db.update<ITB_GUESTBOOK_MESSAGE>(
      GUESTBOOK_MESSAGE_TABLE,
      { id: messageId, record_status: RecordStatus.ACTIVE },
      { is_hidden: Number(hidden), updated_dt: Date.now() },
    );
    if (hidden) this.relay.publish({ type: "message_removed", messageId });
    else if (message.public_text) {
      this.relay.publish({ type: "message_added", message: toWallMessageDto(message) });
    }
    return { updated: true };
  }

  async deleteMessage(messageId: number): Promise<GuestbookDeletedDto> {
    await this.loadMessage(messageId);
    await this.db.update<ITB_GUESTBOOK_MESSAGE>(
      GUESTBOOK_MESSAGE_TABLE,
      { id: messageId, record_status: RecordStatus.ACTIVE },
      { record_status: RecordStatus.DELETED, updated_dt: Date.now() },
    );
    this.relay.publish({ type: "message_removed", messageId });
    return { deleted: true };
  }

  /** Removes the guest and their messages; their phone's session stops working. */
  async removeGuest(guestId: number): Promise<GuestbookDeletedDto> {
    return guestbookLock(guestLock(guestId), async () => {
      const where = { id: guestId, record_status: RecordStatus.ACTIVE };
      const guest = await this.db.findOne<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, where, ["id"]);
      if (!guest) throw new Exceptions.NotFound("Guest not found");
      const deleted = { record_status: RecordStatus.DELETED, updated_dt: Date.now() };
      await this.db.update<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, where, deleted);
      await this.db.update<ITB_GUESTBOOK_MESSAGE>(
        GUESTBOOK_MESSAGE_TABLE,
        { guest_id: guestId, record_status: RecordStatus.ACTIVE },
        deleted,
      );
      this.relay.removeGuest(guestId);
      return { deleted: true as const };
    });
  }

  private async createEvent(body: GuestbookEventBody): Promise<GuestbookAdminEventDto> {
    if (body.title === undefined) throw new Exceptions.InvalidRequest("title", "mandatory");
    if (body.tableCount === undefined) throw new Exceptions.InvalidRequest("tableCount", "mandatory");
    const row = await this.db.insert<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, {
      title: body.title,
      table_count: body.tableCount,
      is_open: Number(body.isOpen ?? false),
      is_paused: Number(body.isPaused ?? false),
      join_token: newSecret(),
      wall_key: newSecret(),
      record_status: RecordStatus.ACTIVE,
      created_dt: Date.now(),
    });
    this.relay.eventChanged(toStateDto(row));
    return this.toAdminDto(row);
  }

  private async updateEvent(
    current: ITB_GUESTBOOK_EVENT,
    changes: Partial<ITB_GUESTBOOK_EVENT>,
  ): Promise<GuestbookAdminEventDto> {
    const data = { ...changes, updated_dt: Date.now() };
    await this.db.update<ITB_GUESTBOOK_EVENT>(
      GUESTBOOK_EVENT_TABLE,
      { id: current.id, record_status: RecordStatus.ACTIVE },
      data,
    );
    const updated = { ...current, ...data };
    this.relay.eventChanged(toStateDto(updated));
    return this.toAdminDto(updated);
  }

  private async assertTablesFit(eventId: number, tableCount: number): Promise<void> {
    const guests = await this.activeGuests(eventId);
    if (guests.some((g) => g.table_no > tableCount)) throw new Exceptions.InvalidRequest("tableCount", "limit");
  }

  private findEvent(): Promise<ITB_GUESTBOOK_EVENT | undefined> {
    return this.db.findOne<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, { record_status: RecordStatus.ACTIVE });
  }

  private async loadEvent(): Promise<ITB_GUESTBOOK_EVENT> {
    const event = await this.findEvent();
    if (!event) throw new Exceptions.NotFound("The guestbook hasn't been set up yet");
    return event;
  }

  private async loadMessage(id: number): Promise<ITB_GUESTBOOK_MESSAGE> {
    const message = await this.db.findOne<ITB_GUESTBOOK_MESSAGE>(GUESTBOOK_MESSAGE_TABLE, {
      id,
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

  private async toAdminDto(event: ITB_GUESTBOOK_EVENT): Promise<GuestbookAdminEventDto> {
    const active = { event_id: event.id, record_status: RecordStatus.ACTIVE };
    return {
      ...toStateDto(event),
      joinToken: event.join_token,
      wallKey: event.wall_key,
      guestCount: await this.db.count<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, active),
      messageCount: await this.db.count<ITB_GUESTBOOK_MESSAGE>(GUESTBOOK_MESSAGE_TABLE, active),
      createdAt: Number(event.created_dt),
    };
  }
}
