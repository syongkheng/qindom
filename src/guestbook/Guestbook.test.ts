import { after, before, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import express from "express";
import { WebSocket } from "ws";
import { createApp } from "../app.js";
import type KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import type { CameraService } from "../camera/Camera.service.js";
import { attachCameraWebSockets } from "../camera/Camera.ws.js";
import { CameraRelay } from "../camera/Camera.relay.js";
import { ErrorHandler } from "../middlewares/ErrorHandler.js";
import { logger } from "../utils/logging/Logger.js";
import { sanitizePath } from "../utils/logging/LogSanitizer.js";
import { signToken } from "../token/Token.service.js";
import mysqlDb from "../config/db/mysql.js";
import { TelegramLogSubscriptionService } from "../utils/logging/TelegramLogSubscriptionService.js";
import { TelegramLogSender } from "../utils/logging/TelegramLogSender.js";
import { GuestbookService } from "./Guestbook.service.js";
import { GuestbookAdminService, toCsvCell } from "./GuestbookAdmin.service.js";
import createGuestbookAdminController from "./GuestbookAdmin.controller.js";
import { GuestbookRelay, GuestbookSocket, MAX_ACTIONS_PER_SECOND, MAX_WALLS_PER_ROOM } from "./Guestbook.relay.js";
import { attachGuestbookWebSockets, GUESTBOOK_WS_PHONE_PATH, GUESTBOOK_WS_WALL_PATH } from "./Guestbook.ws.js";
import {
  cleanText,
  validateAvatar,
  validateCueBody,
  validateJoinBody,
  validateMessageBody,
} from "./Guestbook.validator.js";
import { PRIVACY_POLICY_VERSION } from "../constants/Privacy.js";
import {
  MAX_GUESTBOOKS_EVER_PER_USER,
  MAX_GUESTBOOKS_PER_USER,
  MAX_GUESTS_TOTAL,
  MAX_MESSAGES_PER_GUEST,
  isGuestbookPublicPath,
} from "./Guestbook.constants.js";

const SECRET_NOTE = "only for the couple 秘密";
const ORIGIN = "https://app.example";
const OWNER = 1;
const STRANGER = 2;
const AVATAR = {
  hair: "bob",
  top: "suit",
  bottom: "skirt",
  accessory: "none",
  skinColor: "#AABBCC",
  hairColor: "#000000",
  topColor: "#ffffff",
  bottomColor: "#123456",
};

type Row = Record<string, unknown>;

/** In-memory stand-in for KnexSqlUtilities; honours `columns`, so a missing SELECT column fails a test. */
function fakeDb() {
  const tables = new Map<string, Row[]>();
  const rows = (table: string) => tables.get(table) ?? tables.set(table, []).get(table)!;
  const matching = (table: string, where: Row) =>
    rows(table).filter((row) => Object.entries(where).every(([k, v]) => row[k] === v));
  const pick = (row: Row, columns?: readonly string[]) =>
    !columns || columns[0] === "*" ? { ...row } : Object.fromEntries(columns.map((c) => [c, row[c]]));
  const db = {
    async insert(table: string, data: Row) {
      const row = { id: rows(table).length + 1, ...data };
      rows(table).push(row);
      return { ...row };
    },
    async findOne(table: string, where: Row, columns?: readonly string[]) {
      const row = matching(table, where)[0];
      return row ? pick(row, columns) : undefined;
    },
    async find(table: string, where: Row, options: { columns?: readonly string[] } = {}) {
      return matching(table, where).map((row) => pick(row, options.columns));
    },
    async update(table: string, where: Row, data: Row) {
      const found = matching(table, where);
      for (const row of found) Object.assign(row, data);
      return found;
    },
    async count(table: string, where: Row) {
      return matching(table, where).length;
    },
    async raw() {
      return [];
    },
  };
  return db as unknown as KnexSqlUtilities;
}

function fakeSocket() {
  const sent: any[] = [];
  const closed: number[] = [];
  const socket: GuestbookSocket = {
    bufferedAmount: 0,
    send: (text) => void sent.push(JSON.parse(text)),
    close: (code) => void closed.push(code!),
  };
  return { socket, sent, closed };
}

async function setup(tableCount = 3) {
  const db = fakeDb();
  let time = 0;
  const relay = new GuestbookRelay(() => time);
  const service = new GuestbookService(db, relay);
  const admin = new GuestbookAdminService(db, relay);
  const event = await admin.create(OWNER, { title: "A & B", tableCount, isOpen: true });
  const join = (nickname = "Guest") =>
    service.join(
      event.joinToken,
      validateJoinBody({ nickname, avatar: AVATAR, consentVersion: PRIVACY_POLICY_VERSION }),
    );
  const wall = fakeSocket();
  relay.sendSnapshot(relay.addWall(wall.socket, event.id)!, await service.wall(event.wallKey));
  return { db, relay, service, admin, event, join, wall, advance: (ms: number) => (time += ms) };
}

describe("Guestbook validator", () => {
  test("characters are counted as code points (Chinese and emoji count 1)", () => {
    assert.equal(validateMessageBody({ publicText: "囍".repeat(100) }).publicText!.length, 100);
    assert.ok(validateMessageBody({ publicText: "🎉".repeat(100) }).publicText);
    assert.throws(() => validateMessageBody({ publicText: "🎉".repeat(101) }), /publicText/);
    assert.ok(validateMessageBody({ privateText: "爱".repeat(500) }).privateText);
    assert.throws(() => validateMessageBody({ privateText: "爱".repeat(501) }), /privateText/);
    assert.throws(
      () => validateJoinBody({ nickname: "a".repeat(21), avatar: AVATAR, consentVersion: PRIVACY_POLICY_VERSION }),
      /nickname/,
    );
  });

  test("blank or invisible-only text is refused; control and bidi characters are stripped", () => {
    for (const blank of ["", "   ", "\u200B\u200D\uFEFF", "\u3164\u2800", "\u0000\u0007", "\u202E", "\uD800"]) {
      assert.equal(cleanText(blank), "", JSON.stringify(blank));
      assert.throws(() => validateMessageBody({ publicText: blank, privateText: blank }), /publicText/);
      assert.throws(
        () => validateJoinBody({ nickname: blank, avatar: AVATAR, consentVersion: PRIVACY_POLICY_VERSION }),
        /nickname/,
      );
    }
    assert.equal(cleanText("hi\u0000\nthere\u202E"), "hi there");
    assert.equal(cleanText("a\r\nb", true), "a\nb");
    assert.equal(cleanText("👨‍👩‍👧"), "👨‍👩‍👧");
  });

  test("avatar: only allow-listed parts and #rrggbb colours survive", () => {
    assert.deepEqual(validateAvatar({ ...AVATAR, evil: "x" }), { ...AVATAR, skinColor: "#aabbcc" });
    for (const bad of [{ hair: "wig" }, { skinColor: "red" }, { topColor: "#fff" }, { accessory: undefined }]) {
      assert.throws(() => validateAvatar({ ...AVATAR, ...bad }), /avatar/);
    }
    assert.throws(() => validateAvatar([]), /avatar/);
  });
});

describe("Guestbook service", () => {
  test("privateText never reaches the guest responses, the wall snapshot or the sockets", async () => {
    const { service, admin, event, join, wall, relay } = await setup();
    const { guestToken, guest } = await join();
    const phone = fakeSocket();
    relay.addPhone(phone.socket, event.id, guest.id);

    const posted = await service.postMessage(guestToken, { publicText: "Congrats", privateText: SECRET_NOTE });
    await service.postMessage(guestToken, { publicText: null, privateText: SECRET_NOTE });
    await admin.setHidden(OWNER, event.id, 1, false);

    const everything = JSON.stringify([
      posted,
      await service.me(guestToken),
      await service.wall(event.wallKey),
      await service.publicEvent(event.joinToken),
      wall.sent,
      phone.sent,
    ]);
    assert.ok(!everything.includes(SECRET_NOTE));
    assert.ok(!everything.includes("privateText"));
    // The private-only submission is not pushed; the organiser still gets it.
    assert.equal(wall.sent.filter((m) => m.type === "message_added" && m.message.id === 2).length, 0);
    assert.equal((await admin.listMessages(OWNER, event.id)).messages[1].privateText, SECRET_NOTE);
    assert.ok((await admin.exportCsv(OWNER, event.id)).includes(SECRET_NOTE));
  });

  test("one avatar per phone: joining again with its token restores it", async () => {
    const { service, event, join } = await setup();
    const first = await join();
    const body = validateJoinBody({ nickname: "Other", avatar: AVATAR, consentVersion: PRIVACY_POLICY_VERSION });
    const again = await service.join(event.joinToken, body, first.guestToken);
    assert.equal(again.guest.id, first.guest.id);
    assert.equal(again.guest.nickname, "Guest");
  });

  test("a new guest must have agreed to the privacy policy; it is recorded with the time", async () => {
    const { db, service, event, join } = await setup();
    const { guestToken } = await join();
    const before = Date.now();
    const without = validateJoinBody({ nickname: "No tick", avatar: AVATAR });
    await assert.rejects(service.join(event.joinToken, without), { code: "consent_required" });
    assert.equal(await db.count("tb_guestbook_guest", {}), 1);
    const rows = await db.find<{ consent_dt: number; consent_version: string }>("tb_guestbook_guest", {});
    assert.ok(rows[0].consent_dt <= before);
    assert.equal(rows[0].consent_version, PRIVACY_POLICY_VERSION);
    // a phone that has joined already is not asked again
    assert.ok(await service.join(event.joinToken, without, guestToken));
  });

  test(`at most ${MAX_MESSAGES_PER_GUEST} submissions, also when sent at once`, async () => {
    const { service, join } = await setup();
    const { guestToken } = await join();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => service.postMessage(guestToken, { publicText: "hi", privateText: null })),
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, MAX_MESSAGES_PER_GUEST);
    assert.equal((await service.me(guestToken)).messagesRemaining, 0);
  });

  test(`no seats: a table number is ignored and only the ${MAX_GUESTS_TOTAL} total limits joining`, async () => {
    const { db, service, admin, event, join } = await setup();
    const body = validateJoinBody({
      nickname: "Old link",
      tableNo: 2,
      avatar: AVATAR,
      consentVersion: PRIVACY_POLICY_VERSION,
    });
    const { guest } = await service.join(event.joinToken, body);
    assert.ok(!("tableNo" in guest));
    const results = await Promise.allSettled(Array.from({ length: MAX_GUESTS_TOTAL + 2 }, () => join()));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, MAX_GUESTS_TOTAL - 1);
    const rows = await db.find<{ table_no: number }>("tb_guestbook_guest", {});
    assert.ok(rows.every((r) => r.table_no === 0));
    assert.ok(!("fullTables" in (await service.publicEvent(event.joinToken))));
    assert.ok(!("tableNo" in (await admin.listGuests(OWNER, event.id)).guests[0]));
  });

  test("closed refuses joins and messages", async () => {
    const { service, admin, event, join } = await setup();
    const { guestToken } = await join();
    await admin.update(OWNER, event.id, { isOpen: false });
    await assert.rejects(join(), { code: "guestbook_closed" });
    await assert.rejects(service.postMessage(guestToken, { publicText: "x", privateText: null }), {
      code: "guestbook_closed",
    });
  });

  test("hide, unhide, remove guest and rotate keys", async () => {
    const { service, admin, event, join, wall, relay } = await setup();
    const { guestToken, guest } = await join();
    await service.postMessage(guestToken, { publicText: "hi", privateText: null });
    await admin.setHidden(OWNER, event.id, 1, true);
    assert.deepEqual((await service.wall(event.wallKey)).messages, []);
    assert.deepEqual(wall.sent.at(-1), { type: "message_removed", messageId: 1 });

    const phone = fakeSocket();
    relay.addPhone(phone.socket, event.id, guest.id);
    await admin.removeGuest(OWNER, event.id, guest.id);
    assert.deepEqual(phone.closed, [4401]);
    await assert.rejects(service.me(guestToken), { code: "unauthorized_access" });
    assert.deepEqual((await admin.listMessages(OWNER, event.id)).messages, []);

    const rotated = await admin.rotateWallKey(OWNER, event.id);
    assert.deepEqual(wall.closed, [4401]);
    await assert.rejects(service.wall(event.wallKey), { code: "unauthorized_access" });
    assert.ok(await service.wall(rotated.wallKey));
    await admin.rotateJoinLink(OWNER, event.id);
    await assert.rejects(service.publicEvent(event.joinToken), { code: "entity_not_found" });
  });

  test("a guest removed while their change is in flight does not come back on the wall", async () => {
    const { service, admin, event, join, wall, db } = await setup();
    const { guestToken, guest } = await join();
    const update = db.update.bind(db);
    db.update = (async (...args: Parameters<typeof update>) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return update(...args);
    }) as typeof db.update;

    await Promise.allSettled([
      service.updateAvatar(guestToken, { avatar: validateAvatar(AVATAR) }),
      new Promise((resolve) => setImmediate(resolve)).then(() => admin.removeGuest(OWNER, event.id, guest.id)),
    ]);
    assert.equal(wall.sent.at(-1).type, "guest_removed");
    await assert.rejects(service.updateAvatar(guestToken, { avatar: validateAvatar(AVATAR) }), {
      code: "unauthorized_access",
    });
  });

  test("CSV cells are quoted and formulas neutralised", () => {
    assert.equal(toCsvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
    assert.equal(toCsvCell("a,b"), '"a,b"');
  });
});

describe("Guestbook ownership and accounts", () => {
  /** Two guestbooks: OWNER's (with a guest and a message) and STRANGER's (likewise). */
  async function twoBooks() {
    const context = await setup();
    const { admin, service, join } = context;
    const mine = await join();
    await service.postMessage(mine.guestToken, { publicText: "mine", privateText: SECRET_NOTE });
    const other = await admin.create(STRANGER, { title: "Other", tableCount: 5, isOpen: true });
    const theirs = await service.join(
      other.joinToken,
      validateJoinBody({ nickname: "Theirs", avatar: AVATAR, consentVersion: PRIVACY_POLICY_VERSION }),
    );
    await service.postMessage(theirs.guestToken, { publicText: "theirs", privateText: "their secret" });
    return { ...context, other, mine, theirs };
  }

  const notFound = { code: "entity_not_found" };

  test("another account gets 404 from every owner route, and nothing changes", async () => {
    const { db, relay, admin, event } = await twoBooks();
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      const id = Number(req.headers["x-user"]);
      req.user = { id, username: "u", system: "s", roles: ["SYSTEM_R5"], lastLoggedInDt: null };
      next();
    });
    app.use(createGuestbookAdminController(db, relay), ErrorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`;
    const call = async (user: number, method: string, path: string) => {
      const res = await fetch(url + path, {
        method,
        headers: { "x-user": String(user), "Content-Type": "application/json" },
        body: method === "POST" ? JSON.stringify({ title: "hijacked", isOpen: false, cue: "toast" }) : undefined,
      });
      return { status: res.status, text: await res.text() };
    };

    const before = await admin.get(OWNER, event.id);
    const messages = await admin.listMessages(OWNER, event.id);
    const routes: [string, string][] = [
      ["GET", ""],
      ["POST", ""],
      ["POST", "/delete"],
      ["POST", "/rotate-join-link"],
      ["POST", "/rotate-wall-key"],
      ["POST", "/cue"],
      ["GET", "/guests"],
      ["POST", "/guests/1/delete"],
      ["GET", "/messages"],
      ["POST", "/messages/1/hide"],
      ["POST", "/messages/1/unhide"],
      ["POST", "/messages/1/delete"],
      ["GET", "/export"],
    ];
    const missing = await call(STRANGER, "GET", "/999");
    for (const [method, path] of routes) {
      const res = await call(STRANGER, method, `/${event.id}${path}`);
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.equal(JSON.parse(res.text).data.message, JSON.parse(missing.text).data.message, `${method} ${path}`);
      assert.ok(!res.text.includes(SECRET_NOTE) && !res.text.includes(before.joinToken));
    }
    assert.deepEqual(await admin.get(OWNER, event.id), before);
    assert.deepEqual(await admin.listMessages(OWNER, event.id), messages);

    const list = await call(STRANGER, "GET", "");
    assert.equal(list.status, 200);
    assert.ok(!list.text.includes("A & B") && !list.text.includes("Token") && !list.text.includes("wallKey"));
    assert.equal((await call(OWNER, "GET", `/${event.id}/export`)).status, 200);
    server.closeAllConnections();
    server.close();
  });

  test("guest and message ids of another guestbook are not reachable through your own", async () => {
    const { admin, event, other, theirs, service } = await twoBooks();
    const theirMessage = theirs.guest.id === 2 ? 2 : 0;
    assert.equal(theirMessage, 2);
    await assert.rejects(admin.removeGuest(OWNER, event.id, theirs.guest.id), notFound);
    await assert.rejects(admin.setHidden(OWNER, event.id, theirMessage, true), notFound);
    await assert.rejects(admin.deleteMessage(OWNER, event.id, theirMessage), notFound);
    assert.equal((await service.me(theirs.guestToken)).messages.length, 1);
    assert.equal((await admin.listMessages(STRANGER, other.id)).messages[0].isHidden, false);
    assert.ok(!(await admin.exportCsv(OWNER, event.id)).includes("their secret"));
    assert.deepEqual(
      (await admin.listGuests(OWNER, event.id)).guests.map((g) => g.id),
      [1],
    );
  });

  test("realtime changes and limits stay within their guestbook", async () => {
    const { relay, admin, service, event, other, mine, theirs, wall } = await twoBooks();
    const theirWall = fakeSocket();
    relay.sendSnapshot(relay.addWall(theirWall.socket, other.id)!, await service.wall(other.wallKey));
    assert.deepEqual(
      theirWall.sent[0].guests.map((g: { nickname: string }) => g.nickname),
      ["Theirs"],
    );
    const myPhone = fakeSocket();
    const conn = relay.addPhone(myPhone.socket, event.id, mine.guest.id)!;
    const theirPhone = fakeSocket();
    relay.addPhone(theirPhone.socket, other.id, theirs.guest.id);
    const heard = theirWall.sent.length;

    relay.onAction(conn, "up");
    await admin.update(OWNER, event.id, { isPaused: true });
    await admin.setHidden(OWNER, event.id, 1, true);
    assert.equal(theirWall.sent.length, heard);
    assert.equal(theirPhone.sent.filter((m) => m.type === "event_updated").length, 0);

    const before = wall.sent.length;
    await admin.rotateWallKey(STRANGER, other.id);
    await admin.remove(STRANGER, other.id);
    assert.deepEqual(theirPhone.closed, [4401]);
    assert.deepEqual([wall.closed, myPhone.closed], [[], []]);
    assert.equal(wall.sent.length, before);
  });

  test("a jump reaches the wall; an unknown action does not", async () => {
    const { relay, event, join, wall } = await setup();
    const me = await join();
    const conn = relay.addPhone(fakeSocket().socket, event.id, me.guest.id)!;
    const before = wall.sent.length;
    relay.onAction(conn, "jump");
    relay.onAction(conn, "fly");
    assert.deepEqual(wall.sent.slice(before), [{ type: "action", guestId: me.guest.id, action: "jump" }]);
  });

  test("a phone's session belongs to one guestbook: joining another gives a new avatar", async () => {
    const { service, other, mine } = await twoBooks();
    const body = validateJoinBody({ nickname: "Same phone", avatar: AVATAR, consentVersion: PRIVACY_POLICY_VERSION });
    const joined = await service.join(other.joinToken, body, mine.guestToken);
    assert.notEqual(joined.guest.id, mine.guest.id);
    assert.equal(joined.guestbookId, other.id);
    assert.equal((await service.me(mine.guestToken)).guest.nickname, "Guest");
  });

  test("deleting a guestbook ends its links and sessions and leaves the others", async () => {
    const { admin, service, event, other, mine, theirs, wall, relay } = await twoBooks();
    await admin.remove(OWNER, event.id);
    assert.deepEqual(wall.closed, [4401]);
    assert.equal(relay.roomCount, 0);
    await assert.rejects(service.publicEvent(event.joinToken), notFound);
    await assert.rejects(service.wall(event.wallKey), { code: "unauthorized_access" });
    await assert.rejects(service.me(mine.guestToken), { code: "unauthorized_access" });
    assert.equal(await service.authenticateGuest(mine.guestToken), null);
    await assert.rejects(admin.get(OWNER, event.id), notFound);
    assert.deepEqual((await admin.list(OWNER)).guestbooks, []);
    assert.ok(await service.me(theirs.guestToken));
    assert.ok(await admin.get(STRANGER, other.id));
  });

  test(`at most ${MAX_GUESTBOOKS_PER_USER} guestbooks per account, also when created at once`, async () => {
    const { admin } = await setup(); // already owns one
    const create = () => admin.create(OWNER, { title: "More", tableCount: 1 });
    const results = await Promise.allSettled(Array.from({ length: MAX_GUESTBOOKS_PER_USER + 2 }, create));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, MAX_GUESTBOOKS_PER_USER - 1);
    await assert.rejects(create(), { code: "invalid_request_guestbooks" });
    assert.ok(await admin.create(STRANGER, { title: "Theirs", tableCount: 1 }));
    await admin.remove(OWNER, 1);
    assert.ok(await create());
    await assert.rejects(admin.create(STRANGER, { tableCount: 1 }), /title/);
  });

  test("deleted guestbooks still count towards the lifetime cap", async () => {
    const { admin, event } = await setup();
    let id = event.id;
    for (let i = 1; i < MAX_GUESTBOOKS_EVER_PER_USER; i++) {
      await admin.remove(OWNER, id);
      id = (await admin.create(OWNER, { title: "Again", tableCount: 1 })).id;
    }
    await admin.remove(OWNER, id);
    await assert.rejects(admin.create(OWNER, { title: "Again", tableCount: 1 }), {
      code: "invalid_request_guestbooks",
    });
  });
});

describe("Guestbook relay", () => {
  test("actions are relayed, throttled per guest and ignored while paused", async () => {
    const { relay, admin, event, wall, advance } = await setup();
    const phone = relay.addPhone(fakeSocket().socket, event.id, 7)!;
    const actions = () => wall.sent.filter((m) => m.type === "action").length;

    for (let i = 0; i < MAX_ACTIONS_PER_SECOND + 5; i++) relay.onAction(phone, "up");
    relay.onAction(phone, "teleport");
    assert.equal(actions(), MAX_ACTIONS_PER_SECOND);

    advance(1000);
    await admin.update(OWNER, event.id, { isPaused: true });
    relay.onAction(phone, "say_hi");
    assert.equal(actions(), MAX_ACTIONS_PER_SECOND);
  });

  test("changes made while the snapshot loads are sent after it", () => {
    const relay = new GuestbookRelay();
    const wall = fakeSocket();
    const conn = relay.addWall(wall.socket, 1)!;
    relay.publish(1, { type: "guest_removed", guestId: 1 });
    relay.sendSnapshot(conn, { title: "t", tableCount: 1, isOpen: true, isPaused: false, guests: [], messages: [] });
    assert.deepEqual(
      wall.sent.map((m) => m.type),
      ["snapshot", "guest_removed"],
    );
  });
});

describe("Guestbook moments", () => {
  test("a moment reaches the owner's screens and phones, and says how many screens", async () => {
    const { relay, admin, event, wall } = await setup();
    const phone = fakeSocket();
    relay.addPhone(phone.socket, event.id, 7);

    assert.deepEqual(await admin.cue(OWNER, event.id, "toast"), { screens: 1 });
    assert.deepEqual(wall.sent.at(-1), { type: "cue", cue: "toast" });
    assert.deepEqual(phone.sent.at(-1), { type: "cue", cue: "toast" });

    await assert.rejects(admin.cue(STRANGER, event.id, "stop"), { code: "entity_not_found" });
    assert.deepEqual(wall.sent.at(-1), { type: "cue", cue: "toast" });
  });

  test("a moment is live only: a screen still loading misses it, and paused does not stop it", async () => {
    const { relay, admin, event, wall } = await setup();
    const loading = fakeSocket();
    relay.addWall(loading.socket, event.id);
    await admin.update(OWNER, event.id, { isPaused: true });
    assert.deepEqual(await admin.cue(OWNER, event.id, "march"), { screens: 1 });
    assert.equal(wall.sent.filter((m) => m.type === "cue").length, 1);
    assert.equal(loading.sent.length, 0);
  });

  test("phones are not told to look at a screen that is not there, but a stop always reaches them", async () => {
    const { relay, admin, event } = await setup();
    const phone = fakeSocket();
    relay.addPhone(phone.socket, event.id, 7);
    relay.disconnectWalls(event.id);

    assert.deepEqual(await admin.cue(OWNER, event.id, "cake"), { screens: 0 });
    assert.equal(phone.sent.filter((m) => m.type === "cue").length, 0);
    await admin.cue(OWNER, event.id, "stop");
    assert.deepEqual(phone.sent.at(-1), { type: "cue", cue: "stop" });
  });

  test("only known moments are accepted", () => {
    assert.deepEqual(validateCueBody({ cue: "bouquet", screens: 9 }), { cue: "bouquet" });
    for (const cue of [undefined, "", "dance ", "drop", 3, ["kiss"]]) {
      assert.throws(() => validateCueBody({ cue }), /cue/);
    }
  });
});

describe("Guestbook relay memory", () => {
  test("rooms exist only while connected, screens are capped, and pause survives an empty room", () => {
    const relay = new GuestbookRelay();
    relay.eventChanged(1, { title: "t", tableCount: 1, isOpen: true, isPaused: true });
    assert.equal(relay.roomCount, 0);
    const walls = Array.from({ length: MAX_WALLS_PER_ROOM + 1 }, () => fakeSocket());
    const conns = walls.map((w) => relay.addWall(w.socket, 1));
    assert.equal(conns.at(-1), null);
    assert.deepEqual(walls.at(-1)!.closed, [1013]);
    const phone = fakeSocket();
    const conn = relay.addPhone(phone.socket, 1, 7)!;
    assert.deepEqual(phone.sent, [{ type: "ready", isPaused: true }]);
    for (const c of conns) if (c) relay.removeWall(c);
    relay.removePhone(conn);
    assert.equal(relay.roomCount, 0);
  });
});

describe("Guestbook paths", () => {
  test("public paths exclude the organiser's", () => {
    for (const path of ["/guestbook", "/guestbook/me", "/GUESTBOOK/wall", "/guestbook/administer"]) {
      assert.ok(isGuestbookPublicPath(path), path);
    }
    for (const path of ["/guestbook/admin", "/guestbook/admin/event", "/Guestbook/Admin/", "/guestbooks"]) {
      assert.ok(!isGuestbookPublicPath(path), path);
    }
    assert.equal(sanitizePath("/guestbook/join/abc123?table=1"), "/guestbook/join/[Redacted]");
  });
});

describe("Guestbook HTTP + WebSockets", () => {
  let server: http.Server;
  let base: string;
  let port: number;
  let context: Awaited<ReturnType<typeof setup>>;
  const alerts: number[][] = [];
  const closers: (() => void)[] = [];
  const lines: string[] = [];

  before(async () => {
    for (const level of ["info", "warn", "error"] as const) {
      mock.method(logger, level, (_tag: string, message: string) => lines.push(message));
    }
    mock.method(TelegramLogSubscriptionService.prototype, "listSubscribedChatIdsCached", async () => [1]);
    mock.method(TelegramLogSender, "send", (chats: number[]) => alerts.push(chats));
    context = await setup();
    const app = createApp({
      db: context.db,
      cameraService: {} as CameraService,
      guestbookRelay: context.relay,
      allowedOrigins: [ORIGIN],
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    port = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
    const camera = attachCameraWebSockets(server, {
      service: { authenticateDevice: async () => null, touch: async () => {} },
      relay: new CameraRelay(),
      allowedOrigins: [ORIGIN],
      resolveUser: async () => null,
    });
    const guestbook = attachGuestbookWebSockets(server, {
      service: context.service,
      relay: context.relay,
      allowedOrigins: [ORIGIN],
      authTimeoutMs: 200,
    });
    closers.push(camera.close, guestbook.close);
  });

  after(async () => {
    for (const close of closers) close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    mock.restoreAll();
  });

  const headers = (extra: Record<string, string> = {}) => ({
    "User-Agent": "test",
    "Content-Type": "application/json",
    ...extra,
  });

  test("join over HTTP: not globally rate limited, not alerted, token and note never logged", async () => {
    const { event } = context;
    const res = await fetch(`${base}/guestbook/join/${event.joinToken}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ nickname: "小明", avatar: AVATAR, consentVersion: PRIVACY_POLICY_VERSION }),
    });
    assert.equal(res.status, 200);
    const { data } = (await res.json()) as { data: { guestToken: string } };
    const sent = await fetch(`${base}/guestbook/me/messages`, {
      method: "POST",
      headers: headers({ "X-Guest-Token": data.guestToken }),
      body: JSON.stringify({ privateText: SECRET_NOTE }),
    });
    assert.equal(sent.status, 200);
    for (let i = 0; i < 120; i++) {
      const wall = await fetch(`${base}/guestbook/wall`, { headers: headers({ "X-Wall-Key": event.wallKey }) });
      assert.equal(wall.status, 200);
      await wall.arrayBuffer();
    }
    assert.equal((await fetch(`${base}/guestbook/wall`, { headers: headers() })).status, 401);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(alerts.every((chats) => chats.length === 0));
    const log = lines.join("\n");
    for (const secret of [event.joinToken, event.wallKey, data.guestToken, SECRET_NOTE]) {
      assert.ok(!log.includes(secret));
    }
    assert.ok(log.includes("/guestbook/join/[Redacted]"));
  });

  test("public bodies are capped at a few KB, before any token check", async () => {
    for (const [type, body] of [
      ["application/json", JSON.stringify({ nickname: "x".repeat(20_000) })],
      ["application/x-www-form-urlencoded", `nickname=${"x".repeat(20_000)}`],
    ]) {
      const res = await fetch(`${base}/guestbook/join/nope`, {
        method: "POST",
        headers: headers({ "Content-Type": type }),
        body,
      });
      assert.equal(res.status, 413);
    }
  });

  test("a venue that used up the global limit does not lock the organiser out", async () => {
    const from = { "X-Real-IP": "203.0.113.7" };
    let last = 0;
    for (let i = 0; i < 101; i++) {
      const res = await fetch(`${base}/no-such-route`, { headers: headers(from) });
      last = res.status;
      await res.arrayBuffer();
    }
    assert.equal(last, 429);
    const res = await fetch(`${base}/guestbook/admin/events`, { headers: headers(from) });
    assert.equal(res.status, 401); // reached the sign-in check, not the limiter
  });

  describe("on a venue address that is out of allowance", () => {
    const from = { "X-Real-IP": "203.0.113.9" };
    const previousSecret = process.env.JWT_SECRET;
    let cookie = "";

    before(async () => {
      process.env.JWT_SECRET = "guestbook-test-secret";
      cookie = `jwt_token=${signToken({ id: 1, username: "host", system: "fndom", roles: [], lastLoggedInDt: 1 })}`;
      mock.method(mysqlDb, "findOne", async () => undefined);
      for (const path of ["/no-such-route", "/guestbook/admin/events"]) {
        let last = 0;
        for (let i = 0; i < 101; i++) {
          const res = await fetch(`${base}${path}`, { headers: headers(from) });
          last = res.status;
          await res.arrayBuffer();
        }
        assert.equal(last, 429, path);
      }
    });

    after(() => {
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
    });

    // 401 here is the revocation lookup (mocked: no such user) — the request got past the limiter.
    test("a signed session still reaches the organiser's auth check", async () => {
      const res = await fetch(`${base}/guestbook/admin/events`, { headers: headers({ ...from, Cookie: cookie }) });
      assert.equal(res.status, 401);
    });

    test("session verification has its own per-user limit; login keeps the global one", async () => {
      const post = (path: string, extra: Record<string, string> = {}) =>
        fetch(`${base}${path}`, { method: "POST", headers: headers({ ...from, ...extra }), body: "{}" });
      assert.equal((await post("/auth/verification")).status, 429);
      assert.equal((await post("/auth/verification", { Cookie: "jwt_token=forged" })).status, 429);
      assert.equal((await post("/auth/login", { Cookie: cookie })).status, 429);
      for (let i = 0; i < 60; i++) {
        assert.equal((await post("/auth/verification", { Cookie: cookie })).status, 401);
      }
      assert.equal((await post("/auth/verification", { Cookie: cookie })).status, 429);
    });
  });

  test("organiser bodies are capped too, before the sign-in check", async () => {
    const res = await fetch(`${base}/guestbook/admin/events`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ title: "x".repeat(20_000) }),
    });
    assert.equal(res.status, 413);
  });

  test("owner routes need a login", async () => {
    for (const path of ["/events", "/events/1", "/events/1/messages", "/events/1/export"]) {
      assert.equal((await fetch(`${base}/guestbook/admin${path}`, { headers: headers() })).status, 401, path);
    }
    const res = await fetch(`${base}/guestbook/admin/events`, { method: "POST", headers: headers(), body: "{}" });
    assert.equal(res.status, 401);
  });

  test("any signed-in account can create, but only with the CSRF header", async () => {
    const previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "guestbook-test-secret";
    const token = signToken({ id: 3, username: "new", system: "fndom", roles: [], lastLoggedInDt: 1 });
    const user = mock.method(mysqlDb, "findOne", async () => ({ id: 3, token, roles: "[]" }));
    const post = (extra: Record<string, string>) =>
      fetch(`${base}/guestbook/admin/events`, {
        method: "POST",
        headers: headers({ Cookie: `jwt_token=${token}; csrf_token=abc`, ...extra }),
        body: JSON.stringify({ title: "Mine", tableCount: 2 }),
      });
    assert.equal((await post({})).status, 403);
    assert.equal((await post({ "X-CSRF-Token": "abd" })).status, 403);
    const ok = await post({ "X-CSRF-Token": "abc" });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { data: { title: string } }).data.title, "Mine");
    user.mock.restore();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  test("creating is rate limited per account", async () => {
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      req.user = { id: 77, username: "u", system: "s", roles: [], lastLoggedInDt: null };
      next();
    });
    app.use(createGuestbookAdminController(context.db, context.relay), ErrorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`;
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      statuses.push(res.status);
    }
    assert.deepEqual(statuses, [...Array(10).fill(400), 429]);
    server.closeAllConnections();
    server.close();
  });

  /** Opens a socket and collects what it receives. */
  async function open(path: string, auth: object) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { origin: ORIGIN });
    const received: any[] = [];
    ws.on("message", (data) => received.push(JSON.parse(data.toString())));
    const closed = new Promise<number>((resolve) => ws.on("close", resolve));
    await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
    ws.send(JSON.stringify(auth));
    const next = async (type: string) => {
      for (let i = 0; i < 100; i++) {
        const found = received.find((m) => m.type === type);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`no ${type} message`);
    };
    return { ws, next, closed };
  }

  test("a phone's action reaches the wall; bad credentials are closed", async () => {
    const { event, join } = context;
    const { guestToken, guest } = await join();
    const wall = await open(GUESTBOOK_WS_WALL_PATH, { type: "auth", key: event.wallKey });
    assert.equal((await wall.next("snapshot")).title, "A & B");
    const phone = await open(GUESTBOOK_WS_PHONE_PATH, { type: "auth", token: guestToken });
    await phone.next("ready");
    phone.ws.send(JSON.stringify({ type: "action", action: "left" }));
    assert.deepEqual(await wall.next("action"), { type: "action", guestId: guest.id, action: "left" });

    const bad = await open(GUESTBOOK_WS_WALL_PATH, { type: "auth", key: "0".repeat(48) });
    assert.equal(await bad.closed, 4401);
    const early = await open(GUESTBOOK_WS_PHONE_PATH, { type: "action", action: "up" });
    assert.equal(await early.closed, 4401);
    wall.ws.terminate();
    phone.ws.terminate();
  });

  test("shared dispatcher: foreign origin 403, unknown path 404", async () => {
    const status = (path: string) =>
      new Promise<string>((resolve) => {
        const socket = net.connect(port, "127.0.0.1", () =>
          socket.write(
            `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nOrigin: https://evil.example\r\n\r\n`,
          ),
        );
        socket.once("data", (data) => {
          resolve(data.toString().split(" ")[1]);
          socket.destroy();
        });
      });
    assert.equal(await status(GUESTBOOK_WS_WALL_PATH), "403");
    assert.equal(await status("/guestbook/ws/other"), "404");
  });
});
