import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { requireConsent } from "../utils/ConsentUtilities.js";
import { maskEmail } from "../utils/logging/LogSanitizer.js";
import { AA_AUTH_USER_TABLE } from "../auth/AuthSession.service.js";
import { ITB_AA_AUTH_USER } from "../models/databases/tb_aa_auth_user.js";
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
  MAX_GUESTBOOKS_EVER_PER_USER,
  MAX_GUESTBOOKS_PER_USER,
  REPLAY_NOTES_CONSENT_VERSION,
} from "./Guestbook.constants.js";
import {
  createLock,
  guestbookLock,
  guestLock,
  joinLock,
  keepReset,
  newSecret,
  noteLock,
  onShow,
  toGuestDto,
  toStateDto,
  toWallMessageDto,
} from "./Guestbook.service.js";
import type { GuestbookRelay } from "./Guestbook.relay.js";
import type { AccountAnonymisation } from "../auth/Auth.types.js";
import { isDeletedPlaceholder } from "../auth/AccountDeletion.placeholder.js";
import { NoteCodes } from "./Guestbook.codes.js";
import { NoteUnlock, openNote, signUnlock, UNLOCK_TTL_MS, UnlockBinding, verifyUnlock } from "./Guestbook.notes.js";
import {
  GuestbookAdminEventDto,
  GuestbookAdminGuestListDto,
  GuestbookAdminListDto,
  GuestbookAdminMessageDto,
  GuestbookAdminMessageListDto,
  GuestbookAdminSummaryDto,
  GuestbookCoupleEmailBody,
  GuestbookCreateBody,
  GuestbookNotesCodeSentDto,
  GuestbookUnlockDto,
  GuestbookCue,
  GuestbookCueDto,
  GuestbookDeletedDto,
  GuestbookDeletionImpactDto,
  GuestbookDeletionOutcome,
  GuestbookEventBody,
  GuestbookExtrasBody,
  GuestbookReplayDto,
  GuestbookReplayNoteDto,
  GuestbookReplayNoteListDto,
  GuestbookUpdatedDto,
} from "./Guestbook.types.js";
import { Time } from "../constants/Time.js";

/** In the CSV and nowhere on screen, where fndom has its own words. */
const UNREADABLE_NOTE = "(can't be opened)";

const CSV_HEADER = ["Sent at (UTC)", "Nickname", "Message", "Private note", "Hidden"];
/** Excel needs the BOM to read UTF-8 (Chinese, emoji). */
const CSV_BOM = "\uFEFF";
/** Spreadsheet apps run a cell starting with one of these as a formula. */
const CSV_FORMULA_START = /^[=+\-@\t\r\n＝＋－＠]/;

export function toCsvCell(value: string | number): string {
  const text = String(value);
  const safe = CSV_FORMULA_START.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** A guestbook's guests and messages, as its organisers' lists and export read them. */
export interface GuestbookContents {
  /** The people who joined: the owner's extras are left out. */
  guests: ITB_GUESTBOOK_GUEST[];
  messages: ITB_GUESTBOOK_MESSAGE[];
}

async function activeGuests(db: KnexSqlUtilities, eventId: number): Promise<ITB_GUESTBOOK_GUEST[]> {
  const rows = await db.find<ITB_GUESTBOOK_GUEST>(
    GUESTBOOK_GUEST_TABLE,
    { event_id: eventId, record_status: RecordStatus.ACTIVE },
    { columns: ["id", "event_id", "nickname", "table_no", "avatar", "created_dt"], orderBy: "id" },
  );
  return rows.filter((row) => row.table_no !== EXTRA_TABLE_NO);
}

function activeMessages(db: KnexSqlUtilities, eventId: number): Promise<ITB_GUESTBOOK_MESSAGE[]> {
  return db.find<ITB_GUESTBOOK_MESSAGE>(
    GUESTBOOK_MESSAGE_TABLE,
    { event_id: eventId, record_status: RecordStatus.ACTIVE },
    { orderBy: "id" },
  );
}

export async function guestbookContents(db: KnexSqlUtilities, eventId: number): Promise<GuestbookContents> {
  return { guests: await activeGuests(db, eventId), messages: await activeMessages(db, eventId) };
}

/** The messages of guests who are still there. `unlock` opens the secret notes; without one they stay shut. */
export function toAdminMessages(
  { guests, messages }: GuestbookContents,
  unlock: NoteUnlock | null,
): GuestbookAdminMessageDto[] {
  const byId = new Map(guests.map((g) => [g.id!, g]));
  return messages.flatMap((m): GuestbookAdminMessageDto[] => {
    const guest = byId.get(m.guest_id);
    if (!guest) return [];
    const text = unlock && m.private_text ? openNote(unlock, m) : null;
    return [
      {
        id: m.id!,
        guestId: m.guest_id,
        nickname: guest.nickname,
        publicText: m.public_text,
        privateText: text,
        hasPrivateText: !!m.private_text,
        ...(unlock && m.private_text && text === null && { noteUnreadable: true as const }),
        isHidden: Boolean(m.is_hidden),
        createdAt: Number(m.created_dt),
      },
    ];
  });
}

/** The export file: one row a message, with a column for the secret notes that are open. */
export function toGuestbookCsv(messages: GuestbookAdminMessageDto[]): string {
  const rows = messages.map((m) => [
    new Date(m.createdAt).toISOString(),
    m.nickname,
    m.publicText ?? "",
    m.noteUnreadable ? UNREADABLE_NOTE : (m.privateText ?? ""),
    m.isHidden ? "yes" : "no",
  ]);
  return CSV_BOM + [CSV_HEADER, ...rows].map((row) => row.map(toCsvCell).join(",")).join("\r\n") + "\r\n";
}

/** The account being deleted, as guestbooks know it. */
export interface GuestbookAccountRef {
  userId: number;
  /** The account's verified email, lower case; null when it has none, so it is nobody's couple. */
  email: string | null;
  /** Another active account has verified the same email: it is still theirs, so it isn't rewritten. */
  emailStillInUse: boolean;
}

interface GuestbookDeletionPlan {
  event: Pick<ITB_GUESTBOOK_EVENT, "id" | "user_id" | "title" | "couple_email" | "record_status">;
  isCouple: boolean;
  outcome: GuestbookDeletionOutcome;
}

/** An account that can still sign in. A deleted creator's guestbooks pass to their couples. */
async function hasActiveAccount(db: KnexSqlUtilities, userId: number): Promise<boolean> {
  const where = { id: userId, record_status: RecordStatus.ACTIVE };
  return !!(await db.findOne<ITB_AA_AUTH_USER>(AA_AUTH_USER_TABLE, where, ["id"]));
}

/**
 * What deleting an account does to each guestbook it touches, deleted ones included. One it made for
 * another couple passes to them. One it made as their couple is deleted, and so is one left with nobody to
 * manage it: made by it for a couple who have deleted their account, or naming it as the couple with its
 * creator gone. One someone else made and still manages only loses the couple's email.
 */
async function planGuestbookDeletion(
  db: KnexSqlUtilities,
  { userId, email, emailStillInUse }: GuestbookAccountRef,
): Promise<GuestbookDeletionPlan[]> {
  const find = (where: Partial<ITB_GUESTBOOK_EVENT>) =>
    db.find<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, where, {
      columns: ["id", "user_id", "title", "couple_email", "record_status"],
    });
  // the column's collation also matches accents and the like: only their own address, exactly
  const named = email ? (await find({ couple_email: email })).filter((event) => event.couple_email === email) : [];
  const events = new Map([...(await find({ user_id: userId })), ...named].map((event) => [event.id!, event]));

  const plan: GuestbookDeletionPlan[] = [];
  for (const event of [...events.values()].sort((a, b) => a.id! - b.id!)) {
    const isCreator = event.user_id === userId;
    const isCouple = !!email && event.couple_email === email;
    let outcome: GuestbookDeletionOutcome;
    if (isCreator) {
      outcome = isCouple || isDeletedPlaceholder(event.couple_email) ? "deleted" : "to_couple";
    } else if (emailStillInUse) {
      continue;
    } else {
      outcome = (await hasActiveAccount(db, event.user_id)) ? "couple_email_removed" : "deleted";
    }
    plan.push({ event, isCouple, outcome });
  }
  return plan;
}

/** The guestbooks to tell the user about before they delete their account. */
export async function guestbookDeletionImpact(
  db: KnexSqlUtilities,
  account: GuestbookAccountRef,
): Promise<GuestbookDeletionImpactDto[]> {
  const plan = await planGuestbookDeletion(db, account);
  return Promise.all(
    plan
      .filter(({ event }) => event.record_status === RecordStatus.ACTIVE)
      .map(async ({ event, isCouple, outcome }) => {
        const notes = await db.find<ITB_GUESTBOOK_MESSAGE>(
          GUESTBOOK_MESSAGE_TABLE,
          { event_id: event.id, record_status: RecordStatus.ACTIVE },
          { columns: ["id"], extraWhere: (query) => void query.whereNotNull("private_text") },
        );
        return { id: event.id!, title: event.title, secretNoteCount: notes.length, isCouple, outcome };
      }),
  );
}

/**
 * Account deletion, following `planGuestbookDeletion`: a deleted guestbook loses its title and wishes, and
 * the user's email is replaced wherever it names them as the couple. Guests' nicknames, messages and moments
 * are never touched. Returns the deleted guestbooks, whose live rooms are to be closed after the commit, and
 * those left to someone else, to be looked at again then (`removeIfUnmanaged`).
 */
export async function anonymiseGuestbooks(
  tx: KnexSqlUtilities,
  { placeholder, now, userId, email, emailStillInUse }: AccountAnonymisation & GuestbookAccountRef,
): Promise<{ deleted: number[]; leftToOthers: number[] }> {
  const deleted: number[] = [];
  const leftToOthers: number[] = [];
  for (const { event, isCouple, outcome } of await planGuestbookDeletion(tx, { userId, email, emailStillInUse })) {
    const id = event.id!;
    (outcome === "deleted" ? deleted : leftToOthers).push(id);
    if (outcome === "to_couple") continue;
    await tx.updateMany<ITB_GUESTBOOK_EVENT>(
      GUESTBOOK_EVENT_TABLE,
      { id },
      {
        ...(outcome === "deleted" ? { title: placeholder, wishes: null, record_status: RecordStatus.DELETED } : {}),
        ...(isCouple && !emailStillInUse ? { couple_email: placeholder } : {}),
        updated_dt: now,
      },
    );
  }
  return { deleted, leftToOthers };
}

/**
 * The creator and the couple deleting their accounts at the same moment each still see the other's, so each
 * leaves the guestbook to the other. Run once a deletion has committed (the later of the two sees both): a
 * guestbook whose couple have deleted their account and whose creator has none any more is deleted. Says
 * whether it was, so that its live room can be closed.
 */
export async function removeIfUnmanaged(
  db: KnexSqlUtilities,
  eventId: number,
  { placeholder, now }: Pick<AccountAnonymisation, "placeholder" | "now">,
): Promise<boolean> {
  const active = { id: eventId, record_status: RecordStatus.ACTIVE };
  const event = await db.findOne<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, active, ["user_id", "couple_email"]);
  if (!event || !isDeletedPlaceholder(event.couple_email) || (await hasActiveAccount(db, event.user_id))) return false;
  await db.updateMany<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, active, {
    title: placeholder,
    wishes: null,
    record_status: RecordStatus.DELETED,
    updated_dt: now,
  });
  return true;
}

/** The session a request came with, and the unlock of the secret notes it sent, if any. */
export interface NoteProof {
  sessionToken: string;
  /** The signed-in user's external id, which an unlock is made out to. */
  externalId: string;
  unlockToken?: string;
}

/** A guestbook as one signed-in user stands to it. */
interface Access {
  event: ITB_GUESTBOOK_EVENT;
  isCreator: boolean;
  /** Their verified email is the couple's. */
  isCouple: boolean;
}

/**
 * The organisers' side: a guestbook's creator and its couple (the account whose verified email it names).
 * Every method takes the signed-in user's id and reaches a guestbook only through `load`, so someone
 * else's id (admins' included) is the same 404 as one that doesn't exist. Only the creator may delete it,
 * or the couple once the creator has no account, and only the couple, unlocked, may read its secret notes. Guest and message ids are only looked up
 * within that guestbook.
 */
export class GuestbookAdminService {
  constructor(
    private db: KnexSqlUtilities,
    private relay: GuestbookRelay,
    private codes = new NoteCodes(),
  ) {}

  /** Those they made and those they are the couple of. */
  async list(userId: number): Promise<GuestbookAdminListDto> {
    const email = await this.verifiedEmail(userId);
    const find = (where: Partial<ITB_GUESTBOOK_EVENT>) =>
      this.db.find<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, { ...where, record_status: RecordStatus.ACTIVE });
    // the column's collation also matches accents and the like: keep only what `access` will open
    const named = email ? (await find({ couple_email: email })).filter((event) => event.couple_email === email) : [];
    const events = new Map([...(await find({ user_id: userId })), ...named].map((event) => [event.id!, event]));
    const sorted = [...events.values()].sort((a, b) => a.id! - b.id!);
    return {
      guestbooks: await Promise.all(
        sorted.map((event) => this.toSummaryDto(event, userId, !!email && event.couple_email === email)),
      ),
      maxGuestbooks: MAX_GUESTBOOKS_PER_USER,
    };
  }

  async get(userId: number, eventId: number): Promise<GuestbookAdminEventDto> {
    return this.toAdminDto(await this.access(userId, eventId), userId);
  }

  async create(userId: number, body: GuestbookCreateBody): Promise<GuestbookAdminEventDto> {
    const { title, tableCount } = body;
    if (title === undefined) throw new Exceptions.InvalidRequest("title", "mandatory");
    if (tableCount === undefined) throw new Exceptions.InvalidRequest("tableCount", "mandatory");
    const consentVersion = requireConsent(body.consentVersion);
    // the couple's own account: its email is taken from the account, whatever was sent
    const coupleEmail = body.isCouple ? await this.verifiedEmail(userId) : body.coupleEmail;
    if (!coupleEmail) {
      if (body.isCouple) throw new Exceptions.NoVerifiedEmail();
      throw new Exceptions.InvalidRequest("coupleEmail", "mandatory");
    }
    return guestbookLock(createLock(userId), async () => {
      const count = (where: Partial<ITB_GUESTBOOK_EVENT>) =>
        this.db.count<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, where);
      if (
        (await count({ user_id: userId, record_status: RecordStatus.ACTIVE })) >= MAX_GUESTBOOKS_PER_USER ||
        (await count({ user_id: userId })) >= MAX_GUESTBOOKS_EVER_PER_USER
      ) {
        throw new Exceptions.InvalidRequest("guestbooks", "limit");
      }
      const now = Date.now();
      const row = await this.db.insert<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, {
        user_id: userId,
        title,
        couple_email: coupleEmail,
        consent_dt: now,
        consent_version: consentVersion,
        table_count: tableCount,
        is_open: Number(body.isOpen ?? false),
        is_paused: Number(body.isPaused ?? false),
        join_token: newSecret(),
        wall_key: newSecret(),
        record_status: RecordStatus.ACTIVE,
        created_dt: now,
      });
      return this.toAdminDto(await this.access(userId, row.id!), userId);
    });
  }

  /**
   * Changes whose email reads the secret notes. Until the first one arrives, anyone who manages the
   * guestbook may; after that (deleted notes count) only the couple, unlocked.
   */
  async setCoupleEmail(
    userId: number,
    eventId: number,
    { coupleEmail }: GuestbookCoupleEmailBody,
    proof?: NoteProof,
  ): Promise<GuestbookUpdatedDto> {
    await this.load(userId, eventId);
    return guestbookLock(noteLock(eventId), async () => {
      const access = await this.access(userId, eventId);
      if (await this.hasHadSecretNote(eventId)) this.requireUnlock(access, userId, proof);
      await this.db.update<ITB_GUESTBOOK_EVENT>(
        GUESTBOOK_EVENT_TABLE,
        { id: eventId, record_status: RecordStatus.ACTIVE },
        { couple_email: coupleEmail, updated_dt: Date.now() },
      );
      return { updated: true as const };
    });
  }

  /** Emails the couple a code that will open the secret notes. */
  async sendNotesCode(userId: number, eventId: number, proof: NoteProof): Promise<GuestbookNotesCodeSentDto> {
    const access = await this.access(userId, eventId);
    const binding = this.bindingOf(access, userId, proof);
    return { sent: true, ...(await this.codes.send(binding, access.event.title)) };
  }

  /** A right code is answered with an unlock, for this account, session and guestbook. */
  async unlockNotes(userId: number, eventId: number, code: string, proof: NoteProof): Promise<GuestbookUnlockDto> {
    const binding = this.bindingOf(await this.access(userId, eventId), userId, proof);
    this.codes.use(binding, code);
    return { token: signUnlock(binding), expiresInSeconds: UNLOCK_TTL_MS / Time.SECOND_MS };
  }

  async update(userId: number, eventId: number, body: GuestbookEventBody): Promise<GuestbookAdminEventDto> {
    await this.load(userId, eventId);
    // The join lock: a join reads whether the guestbook is open and still there.
    return guestbookLock(joinLock(eventId), async () => {
      const access = await this.access(userId, eventId);
      const current = access.event;
      const changes: Partial<ITB_GUESTBOOK_EVENT> = {};
      if (body.title !== undefined) changes.title = body.title;
      if (body.tableCount !== undefined) changes.table_count = body.tableCount;
      if (body.isOpen !== undefined) changes.is_open = Number(body.isOpen);
      if (body.isPaused !== undefined) changes.is_paused = Number(body.isPaused);
      if (body.wishes !== undefined) changes.wishes = body.wishes && JSON.stringify(body.wishes);
      if (Object.keys(changes).length === 0) return this.toAdminDto(access, userId);
      return this.updateEvent(access, userId, changes);
    });
  }

  /** Soft delete: its links stop working at once and every open screen and phone is disconnected. */
  async remove(userId: number, eventId: number): Promise<GuestbookDeletedDto> {
    const deletable = async () => {
      const { event, isCreator, isCouple } = await this.access(userId, eventId);
      if (!isCreator && !(await this.canDelete(event, userId, isCouple))) {
        throw new Exceptions.ForbiddenAccess("Only the person who created the guestbook can delete it");
      }
      return event;
    };
    await deletable();
    return guestbookLock(joinLock(eventId), async () => {
      const event = await deletable();
      await this.db.update<ITB_GUESTBOOK_EVENT>(
        GUESTBOOK_EVENT_TABLE,
        { id: eventId, user_id: event.user_id, record_status: RecordStatus.ACTIVE },
        { record_status: RecordStatus.DELETED, updated_dt: Date.now() },
      );
      this.relay.closeRoom(eventId);
      return { deleted: true as const };
    });
  }

  async rotateJoinLink(userId: number, eventId: number): Promise<GuestbookAdminEventDto> {
    return this.updateEvent(await this.access(userId, eventId), userId, { join_token: newSecret() });
  }

  async rotateWallKey(userId: number, eventId: number): Promise<GuestbookAdminEventDto> {
    const event = await this.updateEvent(await this.access(userId, eventId), userId, { wall_key: newSecret() });
    this.relay.disconnectWalls(eventId);
    return event;
  }

  /** Plays a moment on every open screen of this guestbook. */
  async cue(userId: number, eventId: number, cue: GuestbookCue): Promise<GuestbookCueDto> {
    await this.load(userId, eventId);
    // written down before the screens are told, so that it holds with none open
    if (cue === "reset") await keepReset(this.db, eventId);
    const screens = this.relay.cue(eventId, cue);
    // turned down is an ordinary answer, not a failed request: the page says why
    return screens === null ? { screens: 0, refused: true } : { screens };
  }

  async listGuests(userId: number, eventId: number): Promise<GuestbookAdminGuestListDto> {
    await this.load(userId, eventId);
    const { guests, messages } = await guestbookContents(this.db, eventId);
    return {
      guests: guests.map((guest) => ({
        ...toGuestDto(guest),
        messageCount: messages.filter((m) => m.guest_id === guest.id).length,
        createdAt: Number(guest.created_dt),
      })),
    };
  }

  /** The secret notes' words only with an unlock; without one, only that there is a note. */
  async listMessages(userId: number, eventId: number, proof?: NoteProof): Promise<GuestbookAdminMessageListDto> {
    const unlock = this.unlockOf(await this.access(userId, eventId), userId, proof);
    const contents = await guestbookContents(this.db, eventId);
    return { notesUnlocked: !!unlock, messages: toAdminMessages(contents, unlock) };
  }

  /** The day, to be played back: what a screen may show and when. Never a private note: see `replayNotes`. */
  async replay(userId: number, eventId: number): Promise<GuestbookReplayDto> {
    const { event, isCouple } = await this.access(userId, eventId);
    const { guests, messages } = await onShow(this.db, eventId);
    const moments = await this.db.find<ITB_GUESTBOOK_MOMENT>(
      GUESTBOOK_MOMENT_TABLE,
      { event_id: eventId, record_status: RecordStatus.ACTIVE },
      { columns: ["id", "cue", "catcher_guest_id", "created_dt"], orderBy: "created_dt" },
    );
    const present = new Set(guests.map((g) => g.id));
    return {
      title: event.title,
      tableCount: event.table_count,
      guests: guests.map((guest) => ({ ...toGuestDto(guest), createdAt: Number(guest.created_dt) })),
      messages: messages.map(toWallMessageDto),
      moments: moments.map((m) => ({
        cue: m.cue,
        catcherId: present.has(m.catcher_guest_id!) ? m.catcher_guest_id : null,
        createdAt: Number(m.created_dt),
      })),
      isCouple,
    };
  }

  /**
   * The private notes the couple may show when the day is played back, oldest first: of guests who are still
   * there and agreed to a policy that says so, from messages neither hidden nor deleted. Apart from `replay`,
   * so that they are sent only when asked for.
   */
  async replayNotes(userId: number, eventId: number, proof?: NoteProof): Promise<GuestbookReplayNoteListDto> {
    const unlock = this.requireUnlock(await this.access(userId, eventId), userId, proof);
    const active = { event_id: eventId, record_status: RecordStatus.ACTIVE };
    const guests = await this.db.find<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, active, {
      columns: ["id", "nickname", "consent_version"],
    });
    const agreed = new Map(
      guests
        .filter((guest) => (guest.consent_version ?? "") >= REPLAY_NOTES_CONSENT_VERSION)
        .map((guest) => [guest.id!, guest.nickname]),
    );
    const messages = await this.db.find<ITB_GUESTBOOK_MESSAGE>(
      GUESTBOOK_MESSAGE_TABLE,
      { ...active, is_hidden: 0 },
      { columns: ["id", "event_id", "guest_id", "private_text", "created_dt"], orderBy: "created_dt" },
    );
    return {
      notes: messages.flatMap((m): GuestbookReplayNoteDto[] => {
        const nickname = agreed.get(m.guest_id);
        if (nickname === undefined || !m.private_text) return [];
        const text = openNote(unlock, m);
        return [
          {
            id: m.id!,
            guestId: m.guest_id,
            nickname,
            text: text ?? "",
            ...(text === null && { unreadable: true as const }),
            createdAt: Number(m.created_dt),
          },
        ];
      }),
    };
  }

  /** Every message; the secret notes too for the couple when unlocked, and left out otherwise. */
  async exportCsv(userId: number, eventId: number, proof?: NoteProof): Promise<string> {
    const { messages } = await this.listMessages(userId, eventId, proof);
    return toGuestbookCsv(messages);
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

  /**
   * Makes the guestbook hold as many extras as there are looks in the list: those there keep theirs,
   * missing ones are added and surplus ones removed, newest first. An extra is a guest row with no name,
   * marked by its table number, whose token nobody is ever given.
   */
  async setExtras(userId: number, eventId: number, body: GuestbookExtrasBody): Promise<GuestbookAdminEventDto> {
    await this.load(userId, eventId);
    // The join lock: one at a time, and not while the guestbook is being deleted.
    return guestbookLock(joinLock(eventId), async () => {
      const access = await this.access(userId, eventId);
      const where = { event_id: eventId, table_no: EXTRA_TABLE_NO };
      const extras = await this.db.find<ITB_GUESTBOOK_GUEST>(
        GUESTBOOK_GUEST_TABLE,
        { ...where, record_status: RecordStatus.ACTIVE },
        { columns: ["id"], orderBy: "id" },
      );
      for (const { id } of extras.slice(body.avatars.length).reverse()) {
        // made up, so nothing to keep: gone for good
        await this.db.delete<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, { ...where, id });
        this.relay.removeGuest(eventId, id!);
      }
      for (const avatar of body.avatars.slice(extras.length)) {
        const row = await this.db.insert<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, {
          ...where,
          token_hash: sha256Hex(newSecret()),
          nickname: "",
          avatar: JSON.stringify(avatar),
          record_status: RecordStatus.ACTIVE,
          created_dt: Date.now(),
        });
        this.relay.publish(eventId, { type: "guest_joined", guest: toGuestDto(row) });
      }
      return this.toAdminDto(access, userId);
    });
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
    access: Access,
    userId: number,
    changes: Partial<ITB_GUESTBOOK_EVENT>,
  ): Promise<GuestbookAdminEventDto> {
    const current = access.event;
    const data = { ...changes, updated_dt: Date.now() };
    await this.db.update<ITB_GUESTBOOK_EVENT>(
      GUESTBOOK_EVENT_TABLE,
      { id: current.id, user_id: current.user_id, record_status: RecordStatus.ACTIVE },
      data,
    );
    const updated = { ...current, ...data };
    this.relay.eventChanged(updated.id!, toStateDto(updated));
    return this.toAdminDto({ ...access, event: updated }, userId);
  }

  /** The one way to a guestbook: theirs as creator or as the couple, and not deleted. */
  private async access(userId: number, eventId: number): Promise<Access> {
    const event = await this.db.findOne<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, {
      id: eventId,
      record_status: RecordStatus.ACTIVE,
    });
    if (event) {
      const isCreator = event.user_id === userId;
      const isCouple = (await this.verifiedEmail(userId)) === event.couple_email;
      if (isCreator || isCouple) return { event, isCreator, isCouple };
    }
    throw new Exceptions.NotFound("Guestbook not found");
  }

  private async load(userId: number, eventId: number): Promise<ITB_GUESTBOOK_EVENT> {
    return (await this.access(userId, eventId)).event;
  }

  /** The account's email, lower case, once it has proven to be theirs; null otherwise. */
  private async verifiedEmail(userId: number): Promise<string | null> {
    const user = await this.db.findOne<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { id: userId, record_status: RecordStatus.ACTIVE },
      ["email", "email_verified"],
    );
    return user?.email_verified === 1 && user.email ? user.email.trim().toLowerCase() : null;
  }

  /** What a code or unlock is bound to; 403 for anyone but the couple. */
  private bindingOf(access: Access, userId: number, proof: NoteProof): UnlockBinding {
    if (!access.isCouple) throw new Exceptions.ForbiddenAccess("Only the couple can read the secret notes");
    const { id, couple_email } = access.event;
    const { externalId, sessionToken } = proof;
    return { userId, externalId, sessionToken, eventId: id!, coupleEmail: couple_email };
  }

  private unlockOf(access: Access, userId: number, proof?: NoteProof): NoteUnlock | null {
    if (!access.isCouple || !proof) return null;
    return verifyUnlock(proof.unlockToken, this.bindingOf(access, userId, proof));
  }

  private requireUnlock(access: Access, userId: number, proof?: NoteProof): NoteUnlock {
    if (!access.isCouple) throw new Exceptions.ForbiddenAccess("Only the couple can read the secret notes");
    const unlock = this.unlockOf(access, userId, proof);
    if (!unlock) throw new Exceptions.NotesLocked();
    return unlock;
  }

  /** Deleted and hidden notes count: their words are still stored. */
  private async hasHadSecretNote(eventId: number): Promise<boolean> {
    const rows = await this.db.find<ITB_GUESTBOOK_MESSAGE>(
      GUESTBOOK_MESSAGE_TABLE,
      { event_id: eventId },
      { columns: ["id"], limit: 1, extraWhere: (query) => void query.whereNotNull("private_text") },
    );
    return rows.length > 0;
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
  /** The creator may; the couple only once the creator has no account any more. */
  private async canDelete(event: ITB_GUESTBOOK_EVENT, userId: number, isCouple: boolean): Promise<boolean> {
    if (event.user_id === userId) return true;
    return isCouple && !(await hasActiveAccount(this.db, event.user_id));
  }

  private async toSummaryDto(
    event: ITB_GUESTBOOK_EVENT,
    userId: number,
    isCouple: boolean,
  ): Promise<GuestbookAdminSummaryDto> {
    const active = { event_id: event.id, record_status: RecordStatus.ACTIVE };
    const rows = await this.db.count<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, active);
    const extraCount = await this.db.count<ITB_GUESTBOOK_GUEST>(GUESTBOOK_GUEST_TABLE, {
      ...active,
      table_no: EXTRA_TABLE_NO,
    });
    return {
      id: event.id!,
      ...toStateDto(event),
      guestCount: rows - extraCount,
      extraCount,
      messageCount: await this.db.count<ITB_GUESTBOOK_MESSAGE>(GUESTBOOK_MESSAGE_TABLE, active),
      createdAt: Number(event.created_dt),
      isCreator: event.user_id === userId,
      canDelete: await this.canDelete(event, userId, isCouple),
    };
  }

  private async toAdminDto({ event, isCouple }: Access, userId: number): Promise<GuestbookAdminEventDto> {
    const hasHadSecretNote = await this.hasHadSecretNote(event.id!);
    return {
      ...(await this.toSummaryDto(event, userId, isCouple)),
      joinToken: event.join_token,
      wallKey: event.wall_key,
      isCouple,
      coupleEmail: isCouple ? event.couple_email : maskEmail(event.couple_email),
      canChangeCoupleEmail: isCouple || !hasHadSecretNote,
      hasHadSecretNote,
    };
  }
}
