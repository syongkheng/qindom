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
  SceneStage,
} from "./Guestbook.types.js";

/** A leader silent for longer than this is passed over. The wall says something every 5 s. */
export const LEADER_SILENT_MS = 12 * Time.SECOND_MS;
/** A phone is sent the whole picture no more often than this. */
export const FULL_GAP_MS = 2 * Time.SECOND_MS;
export const FAN_OUT_PER_SECOND = 5;
/** Above this a phone is skipped until it has drained; above the next it is disconnected. */
export const SLOW_PHONE_BYTES = 64 * 1024;
export const STUCK_PHONE_BYTES = 1024 * 1024;
/** A screen is told no more than this, however often phones and switches change. */
export const REPORTS_PER_SECOND = 4;
export const SLOW_WALL_BYTES = 64 * 1024;

export interface ScreenSocket {
  readonly bufferedAmount: number;
  send(data: string): void;
  terminate?(): void;
}

export interface ScreenWall {
  socket: ScreenSocket;
  /** Made by the wall page, so that it can take the lead back after a drop. */
  screenId: string | null;
  /** How its own switch stood when it connected. */
  off?: boolean;
}

interface WallState {
  /** To report, or not: what it should have been told. */
  asked: boolean;
  /** To be told again even if nothing has changed: it owes a full picture. */
  owed: boolean;
  /** What it was last told. */
  told: { on: boolean; lead: boolean };
  sentAt: number[];
  timer?: NodeJS.Timeout;
  heardAt: number;
  /** Its own switch is off: it never leads. */
  off: boolean;
}

interface Watcher {
  socket: ScreenSocket;
  /** Has not got the current picture: it is owed the whole of it. */
  needsFull: boolean;
  /** Skipped for being slow, so not to be sent anything until its buffer is empty. */
  slow: boolean;
  /** Has been sent a picture, and not told since that there is none. */
  shown: boolean;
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
  /** Not said by an older wall page. */
  stage?: SceneStage;
}

/** What has changed since the phones were last told. */
interface Delta {
  size?: [number, number];
  spots: Map<number, ScenePosition>;
  moment?: SceneMoment;
  evening?: boolean;
  notes?: boolean;
  stage?: SceneStage;
}

export class GuestbookScreen {
  private readonly guests = new Map<number, GuestbookGuestDto>();
  private readonly messages = new Map<number, { guestId: number; text: string }>();
  private picture: Picture | null = null;
  private readonly walls = new Map<ScreenWall, WallState>();
  private leader: ScreenWall | null = null;
  /**
   * The screens that have had the phones, best claim first: as they came by them, and before the rest one whose
   * switch was last turned on by hand. One back after a drop or a silence takes the phones from a lesser one.
   * The best claim also says whose word is the day's: see `counts`.
   */
  private claims: string[] = [];
  private readonly watchers = new Map<ScreenSocket, Watcher>();
  private readonly fullSentAt = new WeakMap<ScreenSocket, number>();
  private pending: Delta | null = null;
  private flushes: number[] = [];
  private flushTimer?: NodeJS.Timeout;

  constructor(
    private readonly isPaused: () => boolean,
    private readonly send: (socket: ScreenSocket, text: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  // ---- the guestbook ----

  /**
   * A wall whose snapshot has just been sent: it can be asked to report. `since` is what was published
   * while the snapshot was read.
   */
  addWall(wall: ScreenWall, snapshot: GuestbookWallDto, since: { type: string }[] = []): void {
    // with a screen here already the cache is current, and this snapshot may be older than it
    const first = !this.walls.size;
    if (first) this.seed(snapshot);
    const told = { on: false, lead: true };
    const off = wall.off === true;
    this.walls.set(wall, { asked: false, owed: false, told, sentAt: [], heardAt: 0, off });
    if (first) for (const message of since) this.apply(message);
    // its own claim counts as the better too: the old socket of a screen that is back may still be open
    const claim = this.claimOf(wall);
    const reclaims = claim < Infinity && claim <= this.claimOf(this.leader);
    if (!off && (reclaims || !this.leader)) this.lead(wall);
    else this.check();
    this.settle();
  }

  removeWall(wall: ScreenWall): void {
    clearTimeout(this.walls.get(wall)?.timer);
    if (!this.walls.delete(wall)) return;
    if (!this.walls.size) {
      // nothing keeps the cache current without a screen: the next one seeds it again
      this.leader = null;
      this.claims = [];
      this.guests.clear();
      this.messages.clear();
      this.forgetPicture();
      this.tellAll({ type: "room_off" });
      return;
    }
    if (this.leader !== wall) return;
    this.leader = null;
    this.forgetPicture();
    this.handOver(this.successor());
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

  /**
   * A `scene` message. Any wall may say how its switch stands; the rest count only from the leader. A
   * bad one is ignored and the wall kept.
   */
  scene(wall: ScreenWall, message: Record<string, unknown>): void {
    const state = this.walls.get(wall);
    if (!state) return;
    const frame = parseSceneFrame(message);
    if (!frame) return this.check();
    if (frame.off !== undefined) return this.switched(wall, state, frame.off);
    if (wall !== this.leader || !state.asked) return this.check();
    state.heardAt = this.now();

    if (frame.full) return this.replace(frame);
    // nothing to add to: the full frame that was asked for has not come yet
    if (!this.picture) return;
    this.fanOut(this.merge(this.picture, frame));
  }

  /** Passes over a leader that has gone silent. No timer: phones and walls bring us here. */
  check(): void {
    const leader = this.leader;
    const state = leader && this.walls.get(leader);
    if (!leader || !state?.asked || this.now() - state.heardAt <= LEADER_SILENT_MS) return;
    const walls = this.switchedOn();
    const next = walls[(walls.indexOf(leader) + 1) % walls.length]!;
    this.forgetPicture();
    if (next === leader) this.ask(leader, true);
    else this.lead(next);
  }

  private switchedOn(): ScreenWall[] {
    return [...this.walls].filter(([, state]) => !state.off).map(([wall]) => wall);
  }

  /** A screen's claim to the phones: the lower the better, and Infinity for none. */
  private claimOf(wall: ScreenWall | null): number {
    const claim = wall?.screenId ? this.claims.indexOf(wall.screenId) : -1;
    return claim < 0 ? Infinity : claim;
  }

  /** The one of `walls` with the best claim, if any of them has one. */
  private claimant(walls: ScreenWall[]): ScreenWall | undefined {
    return this.claims.map((id) => walls.find((wall) => wall.screenId === id)).find(Boolean);
  }

  /** Who takes over from one that has gone: the best claim among those switched on, else the first of them. */
  private successor(): ScreenWall | undefined {
    const walls = this.switchedOn();
    return this.claimant(walls) ?? walls[0];
  }

  /**
   * A screen saying what it has done or where its couple are. One with the better claim, passed over for its
   * silence, has the phones back.
   */
  spoke(wall: ScreenWall): void {
    const state = this.walls.get(wall);
    if (state && !state.off && this.claimOf(wall) < this.claimOf(this.leader)) this.lead(wall);
  }

  /**
   * A screen switched off gives up the lead, so that another can take it. Switched on by hand it takes it: it
   * is the one somebody wants on the phones, whichever was opened first.
   */
  private switched(wall: ScreenWall, state: WallState, off: boolean): void {
    if (state.off === off) return;
    state.off = off;
    const others = this.claims.filter((id) => id !== wall.screenId);
    if (!off) {
      this.claims = wall.screenId ? [wall.screenId, ...others] : others;
      if (this.leader !== wall) this.lead(wall);
      return;
    }
    // with another screen here it gives up the claim too. The only one open keeps it: a screen that keeps
    // the phones out is still the day's, whatever copy is opened after it
    if (this.walls.size > 1) this.claims = others;
    if (this.leader !== wall) return;
    state.asked = false;
    this.leader = null;
    this.forgetPicture();
    this.handOver(this.successor());
  }

  /** The lead has been left: to `next`, or to nobody, and the phones are told. */
  private handOver(next: ScreenWall | undefined): void {
    if (next) return this.lead(next);
    for (const watcher of this.watchers.values()) {
      if (!watcher.shown) continue;
      watcher.shown = false;
      this.tell(watcher, JSON.stringify({ type: "room_off" }));
    }
    this.settle();
  }

  /**
   * Whether this screen's word is the day's: what it played is kept and said to phones, and where its couple
   * are holds moments back. That is the screen phones follow, unless one with the better claim keeps them out
   * by its switch; with neither, every screen's counts. A second copy, opened to look, has no say.
   */
  counts(wall: ScreenWall): boolean {
    const claimant = this.claimant([...this.walls.keys()]);
    const keeper = claimant && this.walls.get(claimant)!.off ? claimant : this.leader;
    return !keeper || keeper === wall;
  }

  private lead(wall: ScreenWall): void {
    const old = this.leader && this.walls.get(this.leader);
    if (old) old.asked = false;
    this.leader = wall;
    if (wall.screenId && !this.claims.includes(wall.screenId)) this.claims.push(wall.screenId);
    this.forgetPicture();
    if (this.watchers.size) this.ask(wall, true);
    this.settle();
  }

  private ask(wall: ScreenWall, on: boolean): void {
    const state = this.walls.get(wall);
    if (!state || (!on && !state.asked)) return;
    state.asked = on;
    if (on) {
      state.heardAt = this.now();
      state.owed = true;
    }
    this.report(wall, state);
  }

  /** Tells every screen whose place has changed. */
  private settle(): void {
    for (const [wall, state] of this.walls) this.report(wall, state);
  }

  /**
   * Brings a screen up to date: whether to report, and whether phones follow it. Never more than a few
   * a second, and nothing more to one that is not reading; what it should know then follows later.
   */
  private report(wall: ScreenWall, state: WallState): void {
    if (state.timer) return;
    const lead = wall === this.leader;
    const { asked: on, told } = state;
    if (lead === told.lead && on === told.on && !(on && state.owed)) return;
    const now = this.now();
    state.sentAt = state.sentAt.filter((at) => now - at < Time.SECOND_MS);
    const full = state.sentAt.length >= REPORTS_PER_SECOND;
    if (full || wall.socket.bufferedAmount > SLOW_WALL_BYTES) {
      state.timer = setTimeout(
        () => {
          state.timer = undefined;
          this.report(wall, state);
        },
        full ? state.sentAt[0]! + Time.SECOND_MS - now : Time.SECOND_MS,
      ).unref();
      return;
    }
    state.sentAt.push(now);
    state.told = { on, lead };
    state.owed = false;
    this.send(wall.socket, JSON.stringify({ type: "report", on, lead }));
  }

  private replace(frame: SceneFrame): void {
    const { v, size, p = [], moment = ["", 0, 0], evening = false, notes = [], stage } = frame;
    this.picture = {
      v,
      size: size!,
      spots: new Map(),
      moment: { name: "", startedAt: 0, catcherId: 0 },
      evening,
      notes: [],
      stage: stage && this.knownStage(stage),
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
    if (frame.stage) picture.stage = delta.stage = this.knownStage(frame.stage);
    if (frame.notes) {
      this.setNotes(picture, frame.notes);
      delta.notes = true;
    }
    return delta;
  }

  private known(positions: ScenePosition[]): ScenePosition[] {
    return positions.filter(([guestId]) => this.guests.has(guestId));
  }

  private knownStage([stage, back]: SceneStage): SceneStage {
    return [stage, back.filter((guestId) => this.guests.has(guestId))];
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
    if (!watcher) this.watchers.set(socket, (watcher = { socket, needsFull: true, slow: false, shown: false }));
    // asking again means it has not heard from us: send it the whole picture
    watcher.needsFull = true;
    if (!this.leader) return this.tell(watcher, JSON.stringify({ type: "room_off" }));
    this.check();
    if (!this.walls.get(this.leader!)!.asked) this.ask(this.leader!, true);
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
    clearTimeout(this.flushTimer);
    for (const watcher of this.watchers.values()) clearTimeout(watcher.timer);
    for (const state of this.walls.values()) clearTimeout(state.timer);
    this.watchers.clear();
  }

  private forgetPicture(): void {
    this.picture = null;
    this.pending = null;
    for (const watcher of this.watchers.values()) watcher.needsFull = true;
  }

  /** At most `FAN_OUT_PER_SECOND` times a second; what comes faster goes out as soon as it may. */
  private fanOut(delta: Delta): void {
    const waiting = this.pending;
    if (waiting) {
      for (const [id, position] of delta.spots) waiting.spots.set(id, position);
      this.pending = { ...waiting, ...delta, spots: waiting.spots, notes: waiting.notes || delta.notes };
    } else this.pending = delta;
    this.forward();
  }

  private forward(): void {
    if (!this.pending || !this.picture) return;
    const now = this.now();
    this.flushes = this.flushes.filter((at) => now - at < Time.SECOND_MS);
    if (this.flushes.length >= FAN_OUT_PER_SECOND) {
      this.flushTimer ??= setTimeout(
        () => {
          this.flushTimer = undefined;
          this.forward();
        },
        this.flushes[0]! + Time.SECOND_MS - now,
      ).unref();
      return;
    }
    this.flushes.push(now);
    const { size, spots, moment, evening, notes, stage } = this.pending;
    this.pending = null;
    this.tellCurrent({
      type: "room",
      v: this.picture!.v,
      size,
      p: spots.size ? [...spots.values()] : undefined,
      moment,
      evening,
      notes: notes ? this.notes() : undefined,
      stage,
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
      stage: picture.stage,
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
    watcher.shown = true;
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
