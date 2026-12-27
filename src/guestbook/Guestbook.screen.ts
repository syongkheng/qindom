/**
 * The room view of one guestbook: the big screen's latest picture, kept in memory and forwarded to the
 * phones that are watching. The wall is the only authority on where people are; the server only checks
 * what it says, remembers it for late phones and adds the words. Contract: docs/guestbook-protocol.md.
 *
 * Nothing here reads the database, and nothing built here has anyone's private text: the messages it
 * knows come from the wall's snapshot and `publish`, which never carry it.
 */
import { Time } from "../constants/Time.js";
import { parseSceneFrame } from "./Guestbook.validator.js";
import type {
  GuestbookGuestDto,
  GuestbookWallDto,
  GuestbookWallMessageDto,
  RoomNote,
  SceneFrame,
  SceneMoment,
  SceneNote,
  ScenePosition,
} from "./Guestbook.types.js";

/** A leader silent for longer than this is passed over. The wall says something every 5 s. */
export const LEADER_SILENT_MS = 12 * Time.SECOND_MS;
/** A phone is sent the whole picture no more often than this. */
export const FULL_GAP_MS = 2 * Time.SECOND_MS;
export const FAN_OUT_PER_SECOND = 5;
/** Above this a phone is skipped until it has drained; above the next it is disconnected. */
export const SLOW_PHONE_BYTES = 64 * 1024;
export const STUCK_PHONE_BYTES = 1024 * 1024;

export interface ScreenSocket {
  readonly bufferedAmount: number;
  send(data: string): void;
  terminate?(): void;
}

export interface ScreenWall {
  socket: ScreenSocket;
  /** Made by the wall page, so that it can take the lead back after a drop. */
  screenId: string | null;
}

interface WallState {
  /** Asked to report, and not told to stop since. */
  asked: boolean;
  heardAt: number;
  /** Its own switch is off. */
  off: boolean;
}

interface Watcher {
  socket: ScreenSocket;
  /** Has not got the current picture: it is owed the whole of it. */
  needsFull: boolean;
  /** Skipped for being slow, so not to be sent anything until its buffer is empty. */
  slow: boolean;
  timer?: NodeJS.Timeout;
}

/** When each thing runs out, on the server's clock, so that a late phone is told what is left. */
interface Spot {
  x: number;
  y: number;
  hiUntil: number;
  hopUntil: number;
}

interface Picture {
  v: number;
  size: [number, number];
  spots: Map<number, Spot>;
  moment: { name: SceneMoment[0]; startedAt: number; catcherId: number };
  evening: boolean;
  notes: { messageId: number; greeting: 0 | 1; endsAt: number }[];
}

/** What has changed since the phones were last told. */
interface Delta {
  size?: [number, number];
  spots: Map<number, ScenePosition>;
  moment?: SceneMoment;
  evening?: boolean;
  notes?: boolean;
}

export class GuestbookScreen {
  private readonly guests = new Map<number, GuestbookGuestDto>();
  private readonly messages = new Map<number, { guestId: number; text: string }>();
  private picture: Picture | null = null;
  private readonly walls = new Map<ScreenWall, WallState>();
  private leader: ScreenWall | null = null;
  /** The screen id of the first wall to report. */
  private firstId: string | null = null;
  private readonly watchers = new Map<ScreenSocket, Watcher>();
  private readonly fullSentAt = new WeakMap<ScreenSocket, number>();
  private pending: Delta | null = null;
  private flushes: number[] = [];

  constructor(
    private readonly isPaused: () => boolean,
    private readonly send: (socket: ScreenSocket, text: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  // ---- the guestbook ----

  /** A wall whose snapshot has just been sent: it can be asked to report. */
  addWall(wall: ScreenWall, snapshot: GuestbookWallDto): void {
    this.seed(snapshot);
    this.walls.set(wall, { asked: false, heardAt: 0, off: false });
    if (wall.screenId && wall.screenId === this.firstId && this.leader !== wall) this.lead(wall);
    else if (!this.leader) this.lead(wall);
    else this.check();
  }

  removeWall(wall: ScreenWall): void {
    if (!this.walls.delete(wall)) return;
    if (!this.walls.size) {
      // nothing keeps the cache current without a screen: the next one seeds it again
      this.leader = null;
      this.firstId = null;
      this.guests.clear();
      this.messages.clear();
      this.forgetPicture();
      this.tellAll({ type: "room_off" });
      return;
    }
    if (this.leader !== wall) return;
    this.leader = null;
    this.forgetPicture();
    this.lead(this.walls.keys().next().value!);
  }

  /** A change published to the walls. */
  apply(message: { type: string; [key: string]: unknown }): void {
    if (!this.walls.size) return;
    switch (message.type) {
      case "guest_joined":
      case "guest_updated": {
        const guest = message.guest as GuestbookGuestDto;
        this.guests.set(guest.id, guest);
        this.tellCurrent({ type: "room_guest", guest });
        break;
      }
      case "guest_removed":
        this.removeGuest(message.guestId as number);
        break;
      case "message_added": {
        const { id, guestId, publicText } = message.message as GuestbookWallMessageDto;
        this.messages.set(id, { guestId, text: publicText });
        break;
      }
      case "message_removed":
        if (this.messages.delete(message.messageId as number)) this.dropNotes();
        break;
      case "event_updated":
        this.tellNotes();
        break;
    }
    this.check();
  }

  private seed({ guests, messages }: GuestbookWallDto): void {
    this.guests.clear();
    for (const guest of guests) this.guests.set(guest.id, guest);
    this.messages.clear();
    for (const m of messages) this.messages.set(m.id, { guestId: m.guestId, text: m.publicText });
  }

  private removeGuest(guestId: number): void {
    this.guests.delete(guestId);
    this.picture?.spots.delete(guestId);
    this.pending?.spots.delete(guestId);
    for (const [id, message] of this.messages) if (message.guestId === guestId) this.messages.delete(id);
    this.tellCurrent({ type: "room_gone", guestId });
    this.dropNotes();
  }

  /** Forgets notes whose message has gone, and says so at once. */
  private dropNotes(): void {
    if (!this.picture) return;
    const kept = this.picture.notes.filter((note) => this.messages.has(note.messageId));
    if (kept.length === this.picture.notes.length) return;
    this.picture.notes = kept;
    this.tellNotes();
  }

  private tellNotes(): void {
    if (this.picture) this.tellCurrent({ type: "room", v: this.picture.v, notes: this.notes() });
  }

  // ---- the walls ----

  /** A `scene` message. Only the leader's count; a bad one is ignored and the wall kept. */
  scene(wall: ScreenWall, message: Record<string, unknown>): void {
    const state = this.walls.get(wall);
    if (!state || wall !== this.leader || !state.asked) return this.check();
    const frame = parseSceneFrame(message);
    if (!frame) return;
    state.heardAt = this.now();
    this.firstId ??= wall.screenId;

    if (frame.off) {
      state.off = true;
      this.forgetPicture();
      this.tellAll({ type: "room_off" });
      return;
    }
    if (frame.full) state.off = false;
    if (state.off) return;
    if (frame.full) return this.replace(frame);
    // nothing to add to: the full frame that was asked for has not come yet
    if (!this.picture) return;
    this.fanOut(this.merge(this.picture, frame));
  }

  /** Passes over a leader that has gone silent. No timer: phones and walls bring us here. */
  check(): void {
    const leader = this.leader;
    const state = leader && this.walls.get(leader);
    if (!leader || !state?.asked || state.off || this.now() - state.heardAt <= LEADER_SILENT_MS) return;
    const walls = [...this.walls.keys()];
    const next = walls[(walls.indexOf(leader) + 1) % walls.length]!;
    this.forgetPicture();
    if (next === leader) this.ask(leader, true);
    else this.lead(next);
  }

  private lead(wall: ScreenWall): void {
    if (this.leader) this.ask(this.leader, false);
    this.leader = wall;
    this.forgetPicture();
    if (this.watchers.size) this.ask(wall, true);
  }

  private ask(wall: ScreenWall, on: boolean): void {
    const state = this.walls.get(wall);
    if (!state || (!on && !state.asked)) return;
    state.asked = on;
    if (on) {
      state.heardAt = this.now();
      state.off = false;
    }
    this.send(wall.socket, JSON.stringify({ type: "report", on }));
  }

  private replace({ v, size, p = [], moment = ["", 0, 0], evening = false, notes = [] }: SceneFrame): void {
    this.picture = {
      v,
      size: size!,
      spots: new Map(),
      moment: { name: "", startedAt: 0, catcherId: 0 },
      evening,
      notes: [],
    };
    for (const position of this.known(p)) this.picture.spots.set(position[0], this.spot(position));
    this.setMoment(this.picture, moment);
    this.setNotes(this.picture, notes);
    this.pending = null;
    for (const watcher of this.watchers.values()) {
      watcher.needsFull = true;
      this.flush(watcher);
    }
  }

  private merge(picture: Picture, frame: SceneFrame): Delta {
    const delta: Delta = { spots: new Map() };
    picture.v = frame.v;
    if (frame.size) picture.size = delta.size = frame.size;
    for (const position of this.known(frame.p ?? [])) {
      picture.spots.set(position[0], this.spot(position));
      delta.spots.set(position[0], position);
    }
    if (frame.moment) {
      this.setMoment(picture, frame.moment);
      delta.moment = frame.moment;
    }
    if (frame.evening !== undefined) picture.evening = delta.evening = frame.evening;
    if (frame.notes) {
      this.setNotes(picture, frame.notes);
      delta.notes = true;
    }
    return delta;
  }

  private known(positions: ScenePosition[]): ScenePosition[] {
    return positions.filter(([guestId]) => this.guests.has(guestId));
  }

  private spot([, x, y, hi = 0, hop = 0]: ScenePosition): Spot {
    const now = this.now();
    return { x, y, hiUntil: now + hi, hopUntil: now + hop };
  }

  private setMoment(picture: Picture, [name, elapsed, catcherId]: SceneMoment): void {
    const catcher = this.guests.has(catcherId) ? catcherId : 0;
    picture.moment = { name, startedAt: this.now() - elapsed, catcherId: catcher };
  }

  private setNotes(picture: Picture, notes: SceneNote[]): void {
    const now = this.now();
    picture.notes = notes
      .filter(([messageId]) => this.messages.has(messageId))
      .map(([messageId, greeting, remaining]) => ({ messageId, greeting, endsAt: now + remaining }));
  }

  // ---- the phones ----

  watch(socket: ScreenSocket, on: boolean): void {
    if (!on) return this.unwatch(socket);
    let watcher = this.watchers.get(socket);
    if (!watcher) this.watchers.set(socket, (watcher = { socket, needsFull: true, slow: false }));
    // asking again means it has not heard from us: send it the whole picture
    watcher.needsFull = true;
    if (!this.leader) return this.tell(watcher, JSON.stringify({ type: "room_off" }));
    this.check();
    const state = this.walls.get(this.leader!)!;
    if (!state.asked) this.ask(this.leader!, true);
    else if (state.off) this.tell(watcher, JSON.stringify({ type: "room_off" }));
    else this.flush(watcher);
  }

  /** Also for a phone that has gone. The last one to leave stops the wall reporting. */
  unwatch(socket: ScreenSocket): void {
    const watcher = this.watchers.get(socket);
    if (!watcher) return;
    clearTimeout(watcher.timer);
    this.watchers.delete(socket);
    if (this.watchers.size) return;
    if (this.leader) this.ask(this.leader, false);
    // nobody is kept up to date any more, so what we have goes stale
    this.forgetPicture();
  }

  dispose(): void {
    for (const watcher of this.watchers.values()) clearTimeout(watcher.timer);
    this.watchers.clear();
  }

  private forgetPicture(): void {
    this.picture = null;
    this.pending = null;
    for (const watcher of this.watchers.values()) watcher.needsFull = true;
  }

  /** At most `FAN_OUT_PER_SECOND` times a second; what comes faster goes out with the next. */
  private fanOut(delta: Delta): void {
    const waiting = this.pending;
    if (waiting) {
      for (const [id, position] of delta.spots) waiting.spots.set(id, position);
      this.pending = { ...waiting, ...delta, spots: waiting.spots, notes: waiting.notes || delta.notes };
    } else this.pending = delta;

    const now = this.now();
    this.flushes = this.flushes.filter((at) => now - at < Time.SECOND_MS);
    if (this.flushes.length >= FAN_OUT_PER_SECOND) return;
    this.flushes.push(now);
    const { size, spots, moment, evening, notes } = this.pending!;
    this.pending = null;
    this.tellCurrent({
      type: "room",
      v: this.picture!.v,
      size,
      p: spots.size ? [...spots.values()] : undefined,
      moment,
      evening,
      notes: notes ? this.notes() : undefined,
    });
  }

  private notes(): RoomNote[] {
    if (!this.picture || this.isPaused()) return [];
    const now = this.now();
    return this.picture.notes.flatMap(({ messageId, greeting, endsAt }): RoomNote[] => {
      const message = this.messages.get(messageId);
      const left = endsAt - now;
      return message && left > 0 ? [[messageId, message.guestId, message.text, greeting, left]] : [];
    });
  }

  private full(picture: Picture): object {
    const now = this.now();
    const { name, startedAt, catcherId } = picture.moment;
    const left = (until: number) => Math.max(0, until - now);
    return {
      type: "room",
      full: true,
      v: picture.v,
      size: picture.size,
      guests: [...this.guests.values()],
      p: [...picture.spots].map(([id, { x, y, hiUntil, hopUntil }]): ScenePosition => {
        const [hi, hop] = [left(hiUntil), left(hopUntil)];
        if (hop) return [id, x, y, hi, hop];
        return hi ? [id, x, y, hi] : [id, x, y];
      }),
      moment: [name, name ? now - startedAt : 0, catcherId],
      evening: picture.evening,
      notes: this.notes(),
    };
  }

  /** The whole picture to one phone, now or as soon as it may have it. */
  private flush(watcher: Watcher): void {
    const { socket } = watcher;
    if (!watcher.needsFull || !this.picture || this.drop(watcher)) return;
    if (watcher.slow ? socket.bufferedAmount > 0 : socket.bufferedAmount > SLOW_PHONE_BYTES) return;
    const wait = (this.fullSentAt.get(socket) ?? -Infinity) + FULL_GAP_MS - this.now();
    if (wait > 0) {
      watcher.timer ??= setTimeout(() => {
        watcher.timer = undefined;
        this.flush(watcher);
      }, wait).unref();
      return;
    }
    watcher.needsFull = watcher.slow = false;
    this.fullSentAt.set(socket, this.now());
    this.send(socket, JSON.stringify(this.full(this.picture)));
  }

  /** Disconnects a phone that has stopped reading altogether. */
  private drop(watcher: Watcher): boolean {
    if (watcher.socket.bufferedAmount <= STUCK_PHONE_BYTES) return false;
    watcher.socket.terminate?.();
    this.unwatch(watcher.socket);
    return true;
  }

  private tell(watcher: Watcher, text: string): void {
    if (this.drop(watcher)) return;
    if (watcher.socket.bufferedAmount > SLOW_PHONE_BYTES) watcher.needsFull = watcher.slow = true;
    else this.send(watcher.socket, text);
  }

  private tellAll(message: object): void {
    const text = JSON.stringify(message);
    for (const watcher of this.watchers.values()) this.tell(watcher, text);
  }

  /** To the phones that have the picture; the rest are sent the whole of it instead. */
  private tellCurrent(message: object): void {
    const text = JSON.stringify(message);
    for (const watcher of this.watchers.values()) {
      if (watcher.needsFull) this.flush(watcher);
      else this.tell(watcher, text);
    }
  }
}
