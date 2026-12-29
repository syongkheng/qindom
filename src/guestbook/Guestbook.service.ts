import crypto from "crypto";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { requireConsent } from "../utils/ConsentUtilities.js";
import { createKeyedLock } from "../utils/LockUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { Time } from "../constants/Time.js";
import { ITB_GUESTBOOK_EVENT } from "../models/databases/tb_guestbook_event.js";
import { ITB_GUESTBOOK_GUEST } from "../models/databases/tb_guestbook_guest.js";
import { ITB_GUESTBOOK_MESSAGE } from "../models/databases/tb_guestbook_message.js";
import { ITB_GUESTBOOK_MOMENT } from "../models/databases/tb_guestbook_moment.js";
import {
  EXTRA_TABLE_NO,
  GUESTBOOK_EVENT_TABLE,
  GUESTBOOK_GUEST_TABLE,
  GUESTBOOK_MESSAGE_TABLE,
  GUESTBOOK_MOMENT_TABLE,
  MAX_GUESTS_TOTAL,
  MAX_MESSAGES_PER_GUEST,
  MAX_RECORDED_MOMENTS,
  MAX_SECRET_NOTES_PER_GUEST,
  REPEATED_RESET_MS,
  SAME_MOMENT_MS,
  SECRET_BYTES,
  SECRET_PATTERN,
} from "./Guestbook.constants.js";
import type { GuestbookRelay } from "./Guestbook.relay.js";
import { sealNote } from "./Guestbook.notes.js";
import {
  GuestbookAllowanceDto,
  GuestbookAvatar,
  GuestbookAvatarBody,
  GuestbookGuestDto,
  GuestbookJoinBody,
  GuestbookJoinedDto,
  GuestbookMeDto,
  GuestbookMessageBody,
  GuestbookOwnMessageDto,
  GuestbookPlayed,
  GuestbookPostedDto,
  GuestbookPublicEventDto,
  GuestbookStateDto,
  GuestbookRecentDto,
  GuestbookWallDto,
  GuestbookWallMessageDto,
  GuestbookWish,
  PlayedReport,
} from "./Guestbook.types.js";

const GUEST_COLUMNS = ["id", "event_id", "nickname", "avatar"] as const;
/** Deliberately without `private_text`: nothing built from this can leak it. */
const WALL_MESSAGE_COLUMNS = ["id", "guest_id", "public_text", "created_dt"] as const;

export type GuestbookGuestRow = Pick<ITB_GUESTBOOK_GUEST, (typeof GUEST_COLUMNS)[number]>;

/** Check-then-insert must not interleave (single process), or two joins could both take the last place. */
export const guestbookLock = createKeyedLock();
/** A guestbook's joins, settings changes and deletion happen one at a time. */
export const joinLock = (eventId: number) => `join:${eventId}`;
/** One account's creations happen one at a time, so the cap holds. */
export const createLock = (userId: number) => `create:${userId}`;
/** One guest's writes, and their removal, happen one at a time. */
export const guestLock = (guestId: number) => `guest:${guestId}`;
/** A note is written and the couple's email changed one at a time, so no change slips past the first note. */
export const noteLock = (eventId: number) => `notes:${eventId}`;
/** One guestbook's moments are kept one at a time, so two screens' reports cannot both get in. */
const momentLock = (eventId: number) => `moments:${eventId}`;

/**
 * Writes one moment down, unless the day has had its fill of them: `always` is for what the owner asks for,
 * which is never dropped unsaid. Only inside `momentLock`.
 */
async function writeMoment(
  db: KnexSqlUtilities,
  moment: {
    eventId: number;
    cue: GuestbookPlayed;
    catcherId: number | null;
    at: number;
    now: number;
    always?: boolean;
  },
): Promise<boolean> {
  const { eventId, cue, catcherId, at, now, always } = moment;
  const active = { event_id: eventId, record_status: RecordStatus.ACTIVE };
  // by when they were reported, so that no `ago` puts one outside the day
  const lately = await db.find<ITB_GUESTBOOK_MOMENT>(GUESTBOOK_MOMENT_TABLE, active, {
    columns: ["id"],
    limit: MAX_RECORDED_MOMENTS,
    extraWhere: (query) => void query.where("reported_dt", ">", now - Time.DAY_MS),
  });
  if (!always && lately.length >= MAX_RECORDED_MOMENTS) return false;
  const catcher = catcherId
    ? await db.findOne<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, { ...active, id: catcherId }, ["id"])
    : undefined;
  await db.insert<ITB_GUESTBOOK_MOMENT>(GUESTBOOK_MOMENT_TABLE, {
    event_id: eventId,
    cue,
    catcher_guest_id: catcher?.id ?? null,
    record_status: RecordStatus.ACTIVE,
    created_dt: at,
    reported_dt: now,
  });
  return true;
}

/**
 * A reset the owner picks is written as it is asked for: with no screen open, or one whose link has died, the
 * day would otherwise not know of it.
 */
export function keepReset(db: KnexSqlUtilities, eventId: number): Promise<void> {
  return guestbookLock(momentLock(eventId), async () => {
    const now = Date.now();
    if (await repeatReset(db, eventId, now)) return;
    await writeMoment(db, { eventId, cue: "reset", catcherId: null, at: now, now, always: true });
  });
}

/**
 * Asked for again with nothing played since: the reset already written moves on to now, so that pressing it
 * over and over, past the day's limit as it may, adds nothing. Only inside `momentLock`.
 */
async function repeatReset(db: KnexSqlUtilities, eventId: number, now: number): Promise<boolean> {
  const active = { event_id: eventId, record_status: RecordStatus.ACTIVE };
  const [newest] = await db.find<ITB_GUESTBOOK_MOMENT>(GUESTBOOK_MOMENT_TABLE, active, {
    columns: ["id", "cue", "created_dt"],
    orderBy: "created_dt",
    orderDirection: "desc",
    limit: 1,
  });
  if (newest?.cue !== "reset" || Number(newest.created_dt) <= now - REPEATED_RESET_MS) return false;
  const where = { id: newest.id, record_status: RecordStatus.ACTIVE };
  await db.update<ITB_GUESTBOOK_MOMENT>(GUESTBOOK_MOMENT_TABLE, where, { created_dt: now });
  return true;
}

/**
 * A screen's word of a reset already written down moves it to when the screen did it: asked for, it can come
 * before a moment that screen had played and not yet told. False where there is none so close before.
 * Only inside `momentLock`.
 */
async function moveReset(db: KnexSqlUtilities, eventId: number, at: number): Promise<boolean> {
  const rows = await db.find<ITB_GUESTBOOK_MOMENT>(
    GUESTBOOK_MOMENT_TABLE,
    { event_id: eventId, cue: "reset", record_status: RecordStatus.ACTIVE },
    {
      columns: ["id", "created_dt"],
      orderBy: "created_dt",
      extraWhere: (query) => void query.where("created_dt", ">", at - SAME_MOMENT_MS),
    },
  );
  const written = rows.filter((row) => Number(row.created_dt) <= at).pop();
  if (!written) return false;
  const where = { id: written.id, record_status: RecordStatus.ACTIVE };
  await db.update<ITB_GUESTBOOK_MOMENT>(GUESTBOOK_MOMENT_TABLE, where, { created_dt: at });
  return true;
}

/** Who has joined since the last farewell began: they were not there to leave with everyone else. */
function joinedSinceFarewell(recent: GuestbookRecentDto[], guests: { id?: number; created_dt?: number }[]): number[] {
  const farewells = recent.filter(({ cue }) => cue === "farewell");
  if (!farewells.length) return [];
  const began = Date.now() - farewells[farewells.length - 1].ago;
  return guests.filter((guest) => Number(guest.created_dt) > began).map((guest) => guest.id!);
}

export const newSecret = () => crypto.randomBytes(SECRET_BYTES).toString("hex");

export const toStateDto = (event: ITB_GUESTBOOK_EVENT): GuestbookStateDto => ({
  title: event.title,
  tableCount: event.table_count,
  isOpen: Boolean(event.is_open),
  isPaused: Boolean(event.is_paused),
  wishes: event.wishes ? (JSON.parse(event.wishes) as GuestbookWish[]) : null,
});

export const toGuestDto = (guest: GuestbookGuestRow): GuestbookGuestDto => ({
  id: guest.id!,
  nickname: guest.nickname,
  avatar: JSON.parse(guest.avatar) as GuestbookAvatar,
});

type OwnMessageRow = Pick<ITB_GUESTBOOK_MESSAGE, "id" | "public_text" | "private_text" | "created_dt">;

const toOwnMessageDto = (row: OwnMessageRow): GuestbookOwnMessageDto => ({
  id: row.id!,
  publicText: row.public_text,
  hasPrivateText: Boolean(row.private_text),
  createdAt: Number(row.created_dt),
});

/** A submission with no public text is a secret note, and has an allowance of its own. */
function allowance(sent: Pick<ITB_GUESTBOOK_MESSAGE, "public_text">[]): GuestbookAllowanceDto {
  const shown = sent.filter((row) => row.public_text).length;
  return {
    messagesRemaining: Math.max(0, MAX_MESSAGES_PER_GUEST - shown),
    secretNotesRemaining: Math.max(0, MAX_SECRET_NOTES_PER_GUEST - (sent.length - shown)),
  };
}

/** What may be shown of a guestbook: who is still there, and their visible messages without the private part. */
export async function onShow(db: KnexSqlUtilities, eventId: number) {
  const active = { event_id: eventId, record_status: RecordStatus.ACTIVE };
  const guests = await db.find<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, active, {
    columns: [...GUEST_COLUMNS, "created_dt"],
    orderBy: "id",
  });
  const messages = await db.find<ITB_GUESTBOOK_MESSAGE>(
    GUESTBOOK_MESSAGE_TABLE,
    { ...active, is_hidden: 0 },
    { columns: WALL_MESSAGE_COLUMNS, orderBy: "id" },
  );
  const present = new Set(guests.map((g) => g.id));
  return { guests, messages: messages.filter((m) => m.public_text && present.has(m.guest_id)) };
}

/** Guest- and wall-facing side of the guestbook. */
export class GuestbookService {
  /** What screens have reported, by guestbook: [what, when, which screen]. */
  private heard = new Map<number, [cue: GuestbookPlayed, at: number, screen: unknown, id?: number][]>();

  constructor(
    private db: KnexSqlUtilities,
    private relay: GuestbookRelay,
  ) {}

  async publicEvent(joinToken: unknown): Promise<GuestbookPublicEventDto> {
    const event = await this.eventByJoinToken(joinToken);
    return {
      guestbookId: event.id!,
      ...toStateDto(event),
      maxMessagesPerGuest: MAX_MESSAGES_PER_GUEST,
    };
  }

  /** A phone that already has a live session here gets it back (rescan, double tap) instead of a second avatar. */
  async join(joinToken: unknown, body: GuestbookJoinBody, existingToken?: string): Promise<GuestbookJoinedDto> {
    const { id } = await this.eventByJoinToken(joinToken);
    return guestbookLock(joinLock(id!), async () => {
      // read again inside the lock: the owner may have closed it, rotated the link or deleted it
      const event = await this.eventByJoinToken(joinToken);
      const existing = existingToken ? await this.findGuest(existingToken) : null;
      if (existing?.event_id === event.id) {
        return { guestToken: existingToken!, ...(await this.meOf(event, existing!)) };
      }

      if (!event.is_open) throw new Exceptions.GuestbookClosed();
      const consentVersion = requireConsent(body.consentVersion);
      const active = { event_id: event.id, record_status: RecordStatus.ACTIVE };
      const rows = await this.db.count<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, active);
      const extras = await this.db.count<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, {
        ...active,
        table_no: EXTRA_TABLE_NO,
      });
      if (rows - extras >= MAX_GUESTS_TOTAL) throw new Exceptions.InvalidRequest("guests", "limit");

      const guestToken = newSecret();
      const row = await this.db.insert<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, {
        event_id: event.id!,
        token_hash: sha256Hex(guestToken),
        nickname: body.nickname,
        table_no: 0, // unused: there are no seats, the column stays
        avatar: JSON.stringify(body.avatar),
        consent_dt: Date.now(),
        consent_version: consentVersion,
        record_status: RecordStatus.ACTIVE,
        created_dt: Date.now(),
      });
      this.relay.publish(event.id!, { type: "guest_joined", guest: toGuestDto(row) });
      return { guestToken, ...(await this.meOf(event, row)) };
    });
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
      const sent = await this.db.find<ITB_GUESTBOOK_MESSAGE>(
        GUESTBOOK_MESSAGE_TABLE,
        { guest_id: guest.id, record_status: RecordStatus.ACTIVE },
        { columns: ["public_text"] },
      );
      const left = allowance(sent);
      if (!(body.publicText ? left.messagesRemaining : left.secretNotesRemaining)) {
        throw new Exceptions.InvalidRequest("messages", "limit");
      }

      const insert = (privateText: string | null) =>
        this.db.insert<ITB_GUESTBOOK_MESSAGE>(GUESTBOOK_MESSAGE_TABLE, {
          event_id: event.id!,
          guest_id: guest.id!,
          public_text: body.publicText,
          private_text: privateText,
          is_hidden: 0,
          record_status: RecordStatus.ACTIVE,
          created_dt: Date.now(),
        });
      const { privateText } = body;
      const row = privateText
        ? await guestbookLock(noteLock(event.id!), () => insert(sealNote(privateText, event.id!, guest.id!)))
        : await insert(null);
      // A private-only submission has nothing for the wall.
      if (row.public_text) this.relay.publish(event.id!, { type: "message_added", message: toWallMessageDto(row) });
      return { message: toOwnMessageDto(row), ...allowance([...sent, row]) };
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
    const { guests, messages } = await onShow(this.db, event.id!);
    const recent = await this.recentlyPlayed(event.id!);
    return {
      ...toStateDto(event),
      guests: guests.map(toGuestDto),
      messages: messages.map(toWallMessageDto),
      recent,
      newcomers: joinedSinceFarewell(recent, guests),
      now: Date.now(),
    };
  }

  /** What screens have played in the last day, the lights apart, latest last: where the day has got to. */
  private async recentlyPlayed(eventId: number): Promise<GuestbookRecentDto[]> {
    const now = Date.now();
    const rows = await this.db.find<ITB_GUESTBOOK_MOMENT>(
      GUESTBOOK_MOMENT_TABLE,
      { event_id: eventId, record_status: RecordStatus.ACTIVE },
      {
        columns: ["id", "cue", "created_dt"],
        // the latest, however long the day's log has grown
        orderBy: "created_dt",
        orderDirection: "desc",
        limit: MAX_RECORDED_MOMENTS,
        extraWhere: (query) => void query.where("created_dt", ">", now - Time.DAY_MS),
      },
    );
    return rows
      .reverse()
      .filter(({ cue }) => cue !== "lights_on" && cue !== "lights_off")
      .map(({ cue, created_dt }) => ({ cue, ago: now - Number(created_dt) }));
  }

  /**
   * Keeps what a screen has played, for the replay. A second screen saying the same at the same time adds
   * nothing, nor does a report sent again; one screen's own are all kept, so lights switched back and forth end
   * as they did.
   */
  async recordPlayed(eventId: number, screen: unknown, { cue, catcherId, agoMs, id }: PlayedReport): Promise<void> {
    const now = Date.now();
    const at = now - Math.round(agoMs);
    await guestbookLock(momentLock(eventId), async () => {
      const heard = this.heard.get(eventId) ?? [];
      const told = heard.some(([c, t, by, n]) =>
        by === screen ? id !== undefined && n === id : c === cue && Math.abs(t - at) < SAME_MOMENT_MS,
      );
      if (told) return;
      const moved = cue === "reset" && (await moveReset(this.db, eventId, at));
      if (!moved && !(await writeMoment(this.db, { eventId, cue, catcherId, at, now }))) return;
      heard.push([cue, at, screen, id]);
      this.heard.set(eventId, heard.slice(-MAX_RECORDED_MOMENTS));
    });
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
      ...allowance(rows),
    };
  }
}

export function toWallMessageDto(
  row: Pick<ITB_GUESTBOOK_MESSAGE, (typeof WALL_MESSAGE_COLUMNS)[number]>,
): GuestbookWallMessageDto {
  return { id: row.id!, guestId: row.guest_id, publicText: row.public_text!, createdAt: Number(row.created_dt) };
}
