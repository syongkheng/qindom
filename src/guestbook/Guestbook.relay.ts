import { Time } from "../constants/Time.js";
import { GuestbookScreen, ScreenSocket, ScreenWall } from "./Guestbook.screen.js";
import {
  GUESTBOOK_ACTIONS,
  GuestbookAction,
  GuestbookCue,
  GuestbookStage,
  GuestbookStateDto,
  GuestbookWallDto,
  isGuestbookMoment,
} from "./Guestbook.types.js";
import { parseStage } from "./Guestbook.validator.js";

export const GUESTBOOK_CLOSE_REPLACED = 4000;
export const GUESTBOOK_CLOSE_UNAUTHORISED = 4401;
/** Actions per guest per second; the rest are dropped. */
export const MAX_ACTIONS_PER_SECOND = 5;
/**
 * A screen's `played` reports: this many at once, all it kept while offline (fndom keeps as many), then one
 * this often, which "play all" and a hand at the buttons stay under. The rest are dropped unread.
 */
export const PLAYED_BURST = 60;
export const PLAYED_REFILL_MS = 5 * Time.SECOND_MS;
/** A screen's `hush` is passed to every phone, so it is heeded this often at most. */
export const MIN_HUSH_MS = 200;
/** A march-in or goodbye a screen began longer ago than this is no news to phones. */
export const MAX_NEWS_AGO_MS = 5 * Time.SECOND_MS;
/** How long after being asked for either a screen may begin it: a goodbye waits for a march-in to end. */
export const ASKED_MS = 25 * Time.SECOND_MS;
/** Phones are told of these even when begun at the screen: what they say next, and their arrows, depend on them. */
const PHONE_NEWS = ["march", "farewell"] as const;
type PhoneNews = (typeof PHONE_NEWS)[number];
const isPhoneNews = (cue: string): cue is PhoneNews => (PHONE_NEWS as readonly string[]).includes(cue);
/** A wall whose socket buffer exceeds this gets no actions until it drains. */
const MAX_WALL_BUFFER = 1024 * 1024;
/** Sockets held in memory: screens per guestbook, then screens and phones across all of them. */
export const MAX_WALLS_PER_ROOM = 5;
export const MAX_WALL_SOCKETS = 200;
export const MAX_PHONE_SOCKETS = 3000;
export const GUESTBOOK_CLOSE_BUSY = 1013;

/** The slice of a `ws` WebSocket the relay needs — lets tests use fakes. */
export interface GuestbookSocket extends ScreenSocket {
  close(code?: number, reason?: string): void;
}

export interface WallConnection extends ScreenWall {
  socket: GuestbookSocket;
  eventId: number;
  /** Messages held back until the snapshot has been sent; null once it has. */
  queue: string[] | null;
  /** Its allowance of `played` reports, as time saved up towards them. */
  played?: { saved: number; at: number };
  /** Where it says its couple are. An older page never says, and turns nothing down. */
  stage?: GuestbookStage;
  /** When its last `hush` was passed on. */
  hushedAt?: number;
  /** When it was asked for a march-in or a goodbye it has not yet said it began. */
  askedAt?: Partial<Record<PhoneNews, number>>;
}

export interface PhoneConnection {
  socket: GuestbookSocket;
  eventId: number;
  guestId: number;
}

interface Room {
  walls: Set<WallConnection>;
  phones: Map<number, PhoneConnection>;
  /** The room view: the wall's latest picture and who is watching it. */
  screen: GuestbookScreen;
}

/**
 * One room per guestbook, in memory (single PM2 process); a room exists only while something is connected
 * to it. Walls get every change; phones send an action enum, hear about open/paused changes and, while
 * they watch the room view (Guestbook.screen.ts), get the wall's picture.
 * Nothing with `privateText` ever goes through here.
 */
export class GuestbookRelay {
  private readonly rooms = new Map<number, Room>();
  private readonly throttle = new Map<number, { hits: number; resetAt: number }>();
  /** Guestbooks that are paused, whether or not anyone is connected. */
  private readonly paused = new Set<number>();
  private wallCount = 0;
  private phoneCount = 0;

  constructor(private readonly now: () => number = Date.now) {}

  get roomCount(): number {
    return this.rooms.size;
  }

  setPaused(eventId: number, paused: boolean): void {
    if (paused) this.paused.add(eventId);
    else this.paused.delete(eventId);
  }

  // ---- walls ----

  /** Null (and the socket closed) when there is no room for another screen. */
  addWall(
    socket: GuestbookSocket,
    eventId: number,
    screenId: string | null = null,
    off = false,
  ): WallConnection | null {
    const room = this.rooms.get(eventId);
    if ((room?.walls.size ?? 0) >= MAX_WALLS_PER_ROOM || this.wallCount >= MAX_WALL_SOCKETS) {
      this.close(socket, GUESTBOOK_CLOSE_BUSY, "too many screens");
      return null;
    }
    const conn: WallConnection = { socket, eventId, screenId, off, queue: [] };
    this.room(eventId).walls.add(conn);
    this.wallCount++;
    return conn;
  }

  /** Sends the snapshot, then whatever changed while it was being read (the wall upserts by id). */
  sendSnapshot(conn: WallConnection, snapshot: GuestbookWallDto): void {
    const room = this.rooms.get(conn.eventId);
    if (!room?.walls.has(conn)) return;
    // `acks`: reports of what it plays are acknowledged here, so it can keep them until they are
    this.send(conn.socket, JSON.stringify({ type: "snapshot", ...snapshot, acks: true }));
    const queued = conn.queue ?? [];
    for (const text of queued) this.send(conn.socket, text);
    conn.queue = null;
    // the snapshot may be older than what was published meanwhile, so that goes with it
    room.screen.addWall(
      conn,
      snapshot,
      queued.map((text) => JSON.parse(text)),
    );
  }

  removeWall(conn: WallConnection): void {
    const room = this.rooms.get(conn.eventId);
    if (!room?.walls.delete(conn)) return;
    this.wallCount--;
    room.screen.removeWall(conn);
    this.drop(conn.eventId, room);
  }

  publish(eventId: number, message: { type: string; [key: string]: unknown }): void {
    const room = this.rooms.get(eventId);
    if (!room) return;
    const text = JSON.stringify(message);
    for (const wall of room.walls) {
      if (wall.queue) wall.queue.push(text);
      else this.send(wall.socket, text);
    }
    room.screen.apply(message);
  }

  /** The wall key was rotated: every open wall must use the new link. */
  disconnectWalls(eventId: number): void {
    const room = this.rooms.get(eventId);
    if (!room) return;
    for (const wall of room.walls) {
      this.close(wall.socket, GUESTBOOK_CLOSE_UNAUTHORISED, "wall key changed");
      room.screen.removeWall(wall);
    }
    this.wallCount -= room.walls.size;
    room.walls.clear();
    this.drop(eventId, room);
  }

  // ---- phones ----

  /** One socket per guest: a newer one replaces the older. Null when the server has no room for more. */
  addPhone(socket: GuestbookSocket, eventId: number, guestId: number): PhoneConnection | null {
    const previous = this.rooms.get(eventId)?.phones.get(guestId);
    if (!previous && this.phoneCount >= MAX_PHONE_SOCKETS) {
      this.close(socket, GUESTBOOK_CLOSE_BUSY, "too many phones");
      return null;
    }
    if (previous) {
      this.rooms.get(eventId)!.screen.unwatch(previous.socket);
      this.close(previous.socket, GUESTBOOK_CLOSE_REPLACED, "replaced");
    } else this.phoneCount++;
    const conn = { socket, eventId, guestId };
    this.room(eventId).phones.set(guestId, conn);
    this.send(socket, JSON.stringify({ type: "ready", isPaused: this.paused.has(eventId) }));
    return conn;
  }

  removePhone(conn: PhoneConnection): void {
    const room = this.rooms.get(conn.eventId);
    if (room?.phones.get(conn.guestId) !== conn) return;
    this.forgetPhone(room, conn.guestId);
    this.drop(conn.eventId, room);
  }

  /** Whether the phone's room view is on screen. */
  onWatch(conn: PhoneConnection, on: unknown): void {
    const room = this.rooms.get(conn.eventId);
    if (room?.phones.get(conn.guestId) !== conn || typeof on !== "boolean") return;
    room.screen.watch(conn.socket, on);
  }

  /** A wall's `scene` message. */
  onScene(conn: WallConnection, message: Record<string, unknown>): void {
    const room = this.rooms.get(conn.eventId);
    if (room?.walls.has(conn) && !conn.queue) room.screen.scene(conn, message);
  }

  onAction(conn: PhoneConnection, action: unknown): void {
    const room = this.rooms.get(conn.eventId);
    if (room?.phones.get(conn.guestId) !== conn) return;
    room.screen.check();
    if (!GUESTBOOK_ACTIONS.includes(action as GuestbookAction)) return;
    if (!this.allow(conn.guestId) || this.paused.has(conn.eventId)) return;
    const text = JSON.stringify({ type: "action", guestId: conn.guestId, action });
    for (const wall of room.walls) {
      // Actions are only worth showing live: never queued, dropped for a slow wall.
      if (!wall.queue && wall.socket.bufferedAmount <= MAX_WALL_BUFFER) this.send(wall.socket, text);
    }
  }

  /** The owner removed this guest. */
  removeGuest(eventId: number, guestId: number): void {
    const room = this.rooms.get(eventId);
    const phone = room?.phones.get(guestId);
    if (room && phone) {
      this.forgetPhone(room, guestId);
      this.close(phone.socket, GUESTBOOK_CLOSE_UNAUTHORISED, "removed");
      this.drop(eventId, room);
    }
    this.publish(eventId, { type: "guest_removed", guestId });
  }

  /** Title, table count, open or paused changed. */
  eventChanged(eventId: number, state: GuestbookStateDto): void {
    this.setPaused(eventId, state.isPaused);
    this.publish(eventId, { type: "event_updated", ...state });
    const text = JSON.stringify({ type: "event_updated", ...state });
    for (const phone of this.rooms.get(eventId)?.phones.values() ?? []) this.send(phone.socket, text);
  }

  /** A wall's `stage` message. */
  onStage(conn: WallConnection, stage: unknown): void {
    conn.stage = parseStage(stage) ?? conn.stage;
    this.rooms.get(conn.eventId)?.screen.spoke(conn);
  }

  /** A wall's `hush`: it has dropped a moment still to come, or cut a goodbye short. */
  onHush(conn: WallConnection): void {
    // whatever it was asked for and had not begun is gone
    if (conn.askedAt) conn.askedAt.farewell = undefined;
    this.rooms.get(conn.eventId)?.screen.spoke(conn);
    const time = this.now();
    if (time - (conn.hushedAt ?? -Infinity) < MIN_HUSH_MS) return;
    if (this.tellPhones(conn, { type: "hush" })) conn.hushedAt = time;
  }

  /**
   * A moment a screen says it played. False where its word does not count (`GuestbookScreen.counts`): it is not
   * to be kept. Phones hear from the server only of what the couple pick, so a march-in or a goodbye begun at the
   * screen itself is passed on to them.
   */
  onPlayed(conn: WallConnection, cue: string, agoMs: number): boolean {
    const room = this.rooms.get(conn.eventId);
    if (!room?.walls.has(conn)) return false;
    room.screen.spoke(conn);
    if (isPhoneNews(cue)) {
      // one the couple picked the phones had from them, and perhaps a stop since: not to be said again
      const asked = this.now() - (conn.askedAt?.[cue] ?? -Infinity) < ASKED_MS;
      if (conn.askedAt) conn.askedAt[cue] = undefined;
      if (!asked && agoMs < MAX_NEWS_AGO_MS) this.tellPhones(conn, { type: "cue", cue });
    }
    return room.screen.counts(conn);
  }

  /** A screen's numbered report has been dealt with: it need not keep it to send again. */
  ackPlayed(conn: WallConnection, id: number): void {
    this.send(conn.socket, JSON.stringify({ type: "ack", id }));
  }

  /**
   * A moment the owner plays. Live only, so a screen still loading or far behind misses it rather than
   * playing it late. Returns how many screens got it. Phones hear it too, to say what is on the screen,
   * so only when a screen did; a stop or a reset always reaches them, to clear that line.
   *
   * Null for a moment that needs the couple when every screen whose word counts says they are not on its stage:
   * nothing is sent, and it waits for the march-in.
   */
  cue(eventId: number, cue: GuestbookCue): number | null {
    const room = this.rooms.get(eventId);
    if (!room) return 0;
    const walls = [...room.walls].filter((wall) => !wall.queue && wall.socket.bufferedAmount <= MAX_WALL_BUFFER);
    // the screen's own rule: fndom `needsCouple` (apps/wedding/src/constants/Guestbook.ts); change both
    const needsCouple = cue !== "march" && isGuestbookMoment(cue);
    const judges = [...room.walls].filter((wall) => !wall.queue && room.screen.counts(wall));
    if (needsCouple && walls.length && judges.every((wall) => wall.stage && wall.stage !== "here")) return null;
    const text = JSON.stringify({ type: "cue", cue });
    for (const wall of walls) {
      this.send(wall.socket, text);
      // known before the screen says so, for whatever is pressed at once after
      if (wall.stage && cue === "march") wall.stage = "here";
      if (wall.stage && cue === "reset") wall.stage = "away";
      if (isPhoneNews(cue)) wall.askedAt = { ...wall.askedAt, [cue]: this.now() };
    }
    if (walls.length || cue === "stop" || cue === "reset") {
      for (const phone of room.phones.values()) this.send(phone.socket, text);
    }
    return walls.length;
  }

  /** The guestbook was deleted. */
  closeRoom(eventId: number): void {
    this.paused.delete(eventId);
    this.disconnectWalls(eventId);
    const room = this.rooms.get(eventId);
    if (!room) return;
    for (const [guestId, phone] of room.phones) {
      this.forgetPhone(room, guestId);
      this.close(phone.socket, GUESTBOOK_CLOSE_UNAUTHORISED, "deleted");
    }
    this.drop(eventId, room);
  }

  // ---- internals ----

  /** Phones say what is on the day's screen, whatever is done at another. False where nothing went. */
  private tellPhones(wall: WallConnection, message: { type: string; [key: string]: unknown }): boolean {
    const room = this.rooms.get(wall.eventId);
    if (!room?.walls.has(wall) || wall.queue || !room.screen.counts(wall)) return false;
    const text = JSON.stringify(message);
    for (const phone of room.phones.values()) this.send(phone.socket, text);
    return true;
  }

  private room(eventId: number): Room {
    let room = this.rooms.get(eventId);
    if (!room) {
      const screen = new GuestbookScreen(
        () => this.paused.has(eventId),
        (socket, text) => this.send(socket, text),
        this.now,
      );
      room = { walls: new Set(), phones: new Map(), screen };
      this.rooms.set(eventId, room);
    }
    return room;
  }

  private drop(eventId: number, room: Room): void {
    if (room.walls.size || room.phones.size) return;
    room.screen.dispose();
    this.rooms.delete(eventId);
  }

  private forgetPhone(room: Room, guestId: number): void {
    const phone = room.phones.get(guestId);
    if (!phone) return;
    room.screen.unwatch(phone.socket);
    room.phones.delete(guestId);
    this.phoneCount--;
  }

  /** Whether this screen may report one more moment it has played. */
  allowPlayed(conn: WallConnection): boolean {
    const time = this.now();
    const full = PLAYED_BURST * PLAYED_REFILL_MS;
    const { saved, at } = conn.played ?? { saved: full, at: time };
    const has = Math.min(full, saved + time - at);
    const allowed = has >= PLAYED_REFILL_MS;
    conn.played = { saved: allowed ? has - PLAYED_REFILL_MS : has, at: time };
    return allowed;
  }

  private allow(guestId: number): boolean {
    const time = this.now();
    let bucket = this.throttle.get(guestId);
    if (!bucket || bucket.resetAt <= time) {
      if (this.throttle.size >= MAX_PHONE_SOCKETS) this.sweepThrottle(time);
      bucket = { hits: 0, resetAt: time + Time.SECOND_MS };
      this.throttle.set(guestId, bucket);
    }
    return ++bucket.hits <= MAX_ACTIONS_PER_SECOND;
  }

  private sweepThrottle(time: number): void {
    for (const [guestId, bucket] of this.throttle) if (bucket.resetAt <= time) this.throttle.delete(guestId);
  }

  private send(socket: ScreenSocket, text: string): void {
    try {
      socket.send(text);
    } catch {
      // Socket already closing; its close handler cleans up.
    }
  }

  private close(socket: GuestbookSocket, code: number, reason: string): void {
    try {
      socket.close(code, reason);
    } catch {
      // Already closed.
    }
  }
}
