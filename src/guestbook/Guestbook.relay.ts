import { Time } from "../constants/Time.js";
import { GUESTBOOK_ACTIONS, GuestbookAction, GuestbookStateDto, GuestbookWallDto } from "./Guestbook.types.js";

export const GUESTBOOK_CLOSE_REPLACED = 4000;
export const GUESTBOOK_CLOSE_UNAUTHORISED = 4401;
/** Actions per guest per second; the rest are dropped. */
export const MAX_ACTIONS_PER_SECOND = 5;
/** A wall whose socket buffer exceeds this gets no actions until it drains. */
const MAX_WALL_BUFFER = 1024 * 1024;

/** The slice of a `ws` WebSocket the relay needs — lets tests use fakes. */
export interface GuestbookSocket {
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface WallConnection {
  socket: GuestbookSocket;
  /** Messages held back until the snapshot has been sent; null once it has. */
  queue: string[] | null;
}

export interface PhoneConnection {
  socket: GuestbookSocket;
  guestId: number;
}

/**
 * The one guestbook room, in memory (single PM2 process). Walls get every change; phones send only an
 * action enum and hear about open/paused changes. Nothing with `privateText` ever goes through here.
 */
export class GuestbookRelay {
  private readonly walls = new Set<WallConnection>();
  private readonly phones = new Map<number, PhoneConnection>();
  private readonly throttle = new Map<number, { hits: number; resetAt: number }>();
  private paused = false;

  constructor(private readonly now: () => number = Date.now) {}

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  // ---- walls ----

  addWall(socket: GuestbookSocket): WallConnection {
    const conn: WallConnection = { socket, queue: [] };
    this.walls.add(conn);
    return conn;
  }

  /** Sends the snapshot, then whatever changed while it was being read (the wall upserts by id). */
  sendSnapshot(conn: WallConnection, snapshot: GuestbookWallDto): void {
    if (!this.walls.has(conn)) return;
    this.send(conn.socket, JSON.stringify({ type: "snapshot", ...snapshot }));
    for (const text of conn.queue ?? []) this.send(conn.socket, text);
    conn.queue = null;
  }

  removeWall(conn: WallConnection): void {
    this.walls.delete(conn);
  }

  publish(message: { type: string; [key: string]: unknown }): void {
    const text = JSON.stringify(message);
    for (const wall of this.walls) {
      if (wall.queue) wall.queue.push(text);
      else this.send(wall.socket, text);
    }
  }

  /** The wall key was rotated: every open wall must use the new link. */
  disconnectWalls(): void {
    for (const wall of this.walls) this.close(wall.socket, GUESTBOOK_CLOSE_UNAUTHORISED, "wall key changed");
    this.walls.clear();
  }

  // ---- phones ----

  /** One socket per guest: a newer one replaces the older. */
  addPhone(socket: GuestbookSocket, guestId: number): PhoneConnection {
    const previous = this.phones.get(guestId);
    if (previous) this.close(previous.socket, GUESTBOOK_CLOSE_REPLACED, "replaced");
    const conn = { socket, guestId };
    this.phones.set(guestId, conn);
    this.send(socket, JSON.stringify({ type: "ready", isPaused: this.paused }));
    return conn;
  }

  removePhone(conn: PhoneConnection): void {
    if (this.phones.get(conn.guestId) === conn) this.phones.delete(conn.guestId);
  }

  onAction(conn: PhoneConnection, action: unknown): void {
    if (this.phones.get(conn.guestId) !== conn) return;
    if (!GUESTBOOK_ACTIONS.includes(action as GuestbookAction)) return;
    if (!this.allow(conn.guestId) || this.paused) return;
    const text = JSON.stringify({ type: "action", guestId: conn.guestId, action });
    for (const wall of this.walls) {
      // Actions are only worth showing live: never queued, dropped for a slow wall.
      if (!wall.queue && wall.socket.bufferedAmount <= MAX_WALL_BUFFER) this.send(wall.socket, text);
    }
  }

  /** The organiser removed this guest. */
  removeGuest(guestId: number): void {
    const phone = this.phones.get(guestId);
    if (phone) {
      this.phones.delete(guestId);
      this.close(phone.socket, GUESTBOOK_CLOSE_UNAUTHORISED, "removed");
    }
    this.publish({ type: "guest_removed", guestId });
  }

  /** Title, table count, open or paused changed. */
  eventChanged(state: GuestbookStateDto): void {
    this.paused = state.isPaused;
    this.publish({ type: "event_updated", ...state });
    const text = JSON.stringify({ type: "event_updated", ...state });
    for (const phone of this.phones.values()) this.send(phone.socket, text);
  }

  // ---- internals ----

  private allow(guestId: number): boolean {
    const time = this.now();
    let bucket = this.throttle.get(guestId);
    if (!bucket || bucket.resetAt <= time) {
      bucket = { hits: 0, resetAt: time + Time.SECOND_MS };
      this.throttle.set(guestId, bucket);
    }
    return ++bucket.hits <= MAX_ACTIONS_PER_SECOND;
  }

  private send(socket: GuestbookSocket, text: string): void {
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
