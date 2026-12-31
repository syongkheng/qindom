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
import { GuestbookService } from "./Guestbook.service.js";
import { GuestbookAdminService, toCsvCell } from "./GuestbookAdmin.service.js";
import createGuestbookAdminController from "./GuestbookAdmin.controller.js";
import {
  ASKED_MS,
  GuestbookRelay,
  GuestbookSocket,
  MAX_ACTIONS_PER_SECOND,
  MAX_NEWS_AGO_MS,
  MAX_WALLS_PER_ROOM,
  MIN_HUSH_MS,
  PLAYED_BURST,
  PLAYED_REFILL_MS,
} from "./Guestbook.relay.js";
import { attachGuestbookWebSockets, GUESTBOOK_WS_PHONE_PATH, GUESTBOOK_WS_WALL_PATH } from "./Guestbook.ws.js";
import {
  cleanText,
  validateAvatar,
  validateCreateBody,
  validateCueBody,
  validateEventBody,
  validateExtrasBody,
  validateJoinBody,
  validateMessageBody,
  parsePlayedReport,
  parseSceneFrame,
} from "./Guestbook.validator.js";
import type { GuestbookPlayed, PlayedReport } from "./Guestbook.types.js";
import { Time } from "../constants/Time.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { REPORTS_PER_SECOND, SLOW_WALL_BYTES } from "./Guestbook.screen.js";
import { PRIVACY_POLICY_VERSION } from "../constants/Privacy.js";
import {
  EXTRA_TABLE_NO,
  MAX_EXTRAS,
  MAX_GUESTBOOKS_EVER_PER_USER,
  MAX_GUESTBOOKS_PER_USER,
  MAX_GUESTS_TOTAL,
  MAX_MESSAGES_PER_GUEST,
  MAX_RECORDED_MOMENTS,
  MAX_SECRET_NOTES_PER_GUEST,
  REPLAY_NOTES_CONSENT_VERSION,
  SAME_MOMENT_MS,
} from "./Guestbook.constants.js";
import { NOTE_KEY_ENV, openNote, sealNote, signUnlock, UNLOCK_TTL_MS, verifyUnlock } from "./Guestbook.notes.js";
import { NOTES_CODE_COOLDOWN_MS, NOTES_CODE_TTL_MS, NoteCodes } from "./Guestbook.codes.js";
import { MailerUtilities } from "../utils/MailerUtilities.js";
import { up as migrateNotes } from "../migrations/20261229000000_guestbook_secret_notes.js";

// test values only: nothing here loads an env file
process.env[NOTE_KEY_ENV] = "ab".repeat(32);
process.env.JWT_SECRET = "guestbook-test-secret";

const SECRET_NOTE = "only for the couple 秘密";
const ORIGIN = "https://app.example";
const OWNER = 1;
const STRANGER = 2;
/** A third account, for guestbooks made by someone other than the couple. */
const COUPLE = 3;
const EMAILS = { [OWNER]: "owner@example.com", [STRANGER]: "stranger@example.com", [COUPLE]: "couple@example.com" };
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
  const lastIds = new Map<string, number>();
  const db = {
    async insert(table: string, data: Row) {
      const id = (lastIds.get(table) ?? 0) + 1;
      lastIds.set(table, id);
      const row = { id, ...data };
      rows(table).push(row);
      return { ...row };
    },
    async findOne(table: string, where: Row, columns?: readonly string[]) {
      const row = matching(table, where)[0];
      return row ? pick(row, columns) : undefined;
    },
    async find(
      table: string,
      where: Row,
      options: {
        columns?: readonly string[];
        orderBy?: string;
        orderDirection?: "asc" | "desc";
        limit?: number;
        extraWhere?: (query: any) => void;
      } = {},
    ) {
      const tests: ((row: Row) => boolean)[] = [];
      // the two conditions the guestbook asks for itself
      options.extraWhere?.({
        whereNotNull: (column: string) => tests.push((row) => row[column] != null),
        where: (column: string, operator: string, value: number) => {
          assert.equal(operator, ">");
          tests.push((row) => (row[column] as number) > value);
        },
      });
      const by = options.orderBy;
      const way = options.orderDirection === "desc" ? -1 : 1;
      return matching(table, where)
        .filter((row) => tests.every((t) => t(row)))
        .sort((a, b) => (by ? way * (Number(a[by]) - Number(b[by])) : 0))
        .slice(0, options.limit)
        .map((row) => pick(row, options.columns));
    },
    async update(table: string, where: Row, data: Row) {
      const found = matching(table, where);
      for (const row of found) Object.assign(row, data);
      return found;
    },
    async delete(table: string, where: Row) {
      const gone = new Set(matching(table, where));
      tables.set(
        table,
        rows(table).filter((row) => !gone.has(row)),
      );
      return gone.size;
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

/** A new guestbook as the form sends it: by default its creator is one of the couple. */
const newBook = (body: Record<string, unknown> = {}) => ({
  consentVersion: PRIVACY_POLICY_VERSION,
  isCouple: true,
  ...body,
});

const externalIdOf = (userId: number) => `gbUser${String(userId).padStart(2, "0")}`;

/** What a signed-in user's request carries for the notes, before any unlock. */
const signedIn = (userId: number, sessionToken = "session") => ({ externalId: externalIdOf(userId), sessionToken });

/** An unlock as the couple's browser would send it, without going through the emailed code. */
const unlocked = (userId: number, eventId: number, coupleEmail: string, sessionToken = "session") => ({
  ...signedIn(userId, sessionToken),
  unlockToken: signUnlock({ ...signedIn(userId, sessionToken), userId, eventId, coupleEmail }),
});

async function setup(tableCount = 3) {
  const db = fakeDb();
  let time = 0;
  const relay = new GuestbookRelay(() => time);
  const service = new GuestbookService(db, relay);
  const admin = new GuestbookAdminService(db, relay);
  for (const email of Object.values(EMAILS)) {
    await db.insert<Row>("tb_aa_auth_user", { email, email_verified: 1, record_status: RecordStatus.ACTIVE });
  }
  const event = await admin.create(OWNER, newBook({ title: "A & B", tableCount, isOpen: true }));
  const join = (nickname = "Guest") =>
    service.join(
      event.joinToken,
      validateJoinBody({ nickname, avatar: AVATAR, consentVersion: PRIVACY_POLICY_VERSION }),
    );
  const wall = fakeSocket();
  const screen = relay.addWall(wall.socket, event.id)!;
  relay.sendSnapshot(screen, await service.wall(event.wallKey));
  return { db, relay, service, admin, event, join, wall, screen, advance: (ms: number) => (time += ms) };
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

describe("Guestbook message choices", () => {
  test("ready-made ids or the owner's own words, one to six; null is the standard ones", () => {
    const wishes = [
      { id: "love", en: "dropped" },
      { icon: "cheers", en: "  Huat ah!  ", zh: "" },
      { icon: "love", zh: "幸福美满" },
    ];
    assert.deepEqual(validateEventBody({ wishes }).wishes, [
      { id: "love" },
      { icon: "cheers", en: "Huat ah!" },
      { icon: "love", zh: "幸福美满" },
    ]);
    assert.deepEqual(validateEventBody({ wishes: null }), { wishes: null });
    assert.deepEqual(validateEventBody({ title: "A" }), { title: "A" });
    const longest = { icon: "love", en: "x".repeat(24), zh: "囍".repeat(10) };
    assert.equal(validateEventBody({ wishes: Array(6).fill(longest) }).wishes!.length, 6);
    for (const bad of [
      [],
      Array(7).fill({ id: "love" }),
      {},
      "love",
      [null],
      ["love"],
      [{}],
      [{ id: "Love" }],
      [{ id: "a".repeat(17) }],
      [{ icon: "love" }],
      [{ icon: "love", en: " ", zh: "\u200B" }],
      [{ icon: "love", en: "x".repeat(25) }],
      [{ icon: "love", zh: "囍".repeat(11) }],
      [{ icon: "no such", en: "hi" }],
      [{ icon: "love", en: 3 }],
    ]) {
      assert.throws(() => validateEventBody({ wishes: bad }), /wishes/, JSON.stringify(bad));
    }
  });

  test("they reach phones and screens at once, and stay until the owner changes them", async () => {
    const { service, admin, event, join, wall } = await setup();
    assert.equal(event.wishes, null);
    const { guestToken } = await join();
    const wishes = [{ id: "love" }, { icon: "cheers", en: "Huat ah!" }];
    assert.deepEqual((await admin.update(OWNER, event.id, { wishes })).wishes, wishes);
    assert.deepEqual(wall.sent.at(-1).wishes, wishes);
    assert.deepEqual((await service.me(guestToken)).event.wishes, wishes);
    assert.deepEqual((await service.publicEvent(event.joinToken)).wishes, wishes);
    assert.deepEqual((await admin.update(OWNER, event.id, { title: "C & D" })).wishes, wishes);
    assert.equal((await admin.update(OWNER, event.id, { wishes: null })).wishes, null);
    assert.equal((await service.me(guestToken)).event.wishes, null);
    await assert.rejects(admin.update(STRANGER, event.id, { wishes }), { code: "entity_not_found" });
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
    const proof = unlocked(OWNER, event.id, EMAILS[OWNER]);
    assert.equal((await admin.listMessages(OWNER, event.id, proof)).messages[1].privateText, SECRET_NOTE);
    assert.ok((await admin.exportCsv(OWNER, event.id, proof)).includes(SECRET_NOTE));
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

  test("secret notes have an allowance of their own: neither kind uses up the other", async () => {
    const { service, join } = await setup();
    const { guestToken, ...joined } = await join();
    assert.deepEqual([joined.messagesRemaining, joined.secretNotesRemaining], [3, MAX_SECRET_NOTES_PER_GUEST]);
    const note = { publicText: null, privateText: SECRET_NOTE };
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => service.postMessage(guestToken, note)));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, MAX_SECRET_NOTES_PER_GUEST);

    const shown = await service.postMessage(guestToken, { publicText: "hi", privateText: null });
    assert.deepEqual([shown.messagesRemaining, shown.secretNotesRemaining], [2, 0]);
    // one with both is a message for the screen
    const both = await service.postMessage(guestToken, { publicText: "hi", privateText: SECRET_NOTE });
    assert.deepEqual([both.messagesRemaining, both.secretNotesRemaining], [1, 0]);
    await service.postMessage(guestToken, { publicText: "hi", privateText: null });
    const me = await service.me(guestToken);
    assert.deepEqual([me.messagesRemaining, me.secretNotesRemaining, me.messages.length], [0, 0, 6]);
    for (const body of [note, { publicText: "more", privateText: null }]) {
      await assert.rejects(service.postMessage(guestToken, body), { code: "invalid_request_messages" });
    }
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
    const other = await admin.create(STRANGER, newBook({ title: "Other", tableCount: 5, isOpen: true }));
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
        body:
          method === "POST"
            ? JSON.stringify({
                title: "hijacked",
                isOpen: false,
                cue: "toast",
                avatars: [AVATAR],
                coupleEmail: "stranger@example.com",
                code: "123456",
              })
            : undefined,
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
      ["POST", "/extras"],
      ["GET", "/guests"],
      ["POST", "/guests/1/delete"],
      ["GET", "/messages"],
      ["POST", "/messages/1/hide"],
      ["POST", "/messages/1/unhide"],
      ["POST", "/messages/1/delete"],
      ["GET", "/export"],
      ["GET", "/replay"],
      ["GET", "/replay/notes"],
      ["POST", "/couple-email"],
      ["POST", "/notes/code"],
      ["POST", "/notes/unlock"],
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
    // theirs to manage, but the notes stay shut without an unlock
    assert.equal((await call(OWNER, "GET", `/${event.id}/replay/notes`)).status, 403);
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
    const create = () => admin.create(OWNER, newBook({ title: "More", tableCount: 1 }));
    const results = await Promise.allSettled(Array.from({ length: MAX_GUESTBOOKS_PER_USER + 2 }, create));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, MAX_GUESTBOOKS_PER_USER - 1);
    await assert.rejects(create(), { code: "invalid_request_guestbooks" });
    assert.ok(await admin.create(STRANGER, newBook({ title: "Theirs", tableCount: 1 })));
    await admin.remove(OWNER, 1);
    assert.ok(await create());
    await assert.rejects(admin.create(STRANGER, newBook({ tableCount: 1 })), /title/);
  });

  test("deleted guestbooks still count towards the lifetime cap", async () => {
    const { admin, event } = await setup();
    let id = event.id;
    for (let i = 1; i < MAX_GUESTBOOKS_EVER_PER_USER; i++) {
      await admin.remove(OWNER, id);
      id = (await admin.create(OWNER, newBook({ title: "Again", tableCount: 1 }))).id;
    }
    await admin.remove(OWNER, id);
    await assert.rejects(admin.create(OWNER, newBook({ title: "Again", tableCount: 1 })), {
      code: "invalid_request_guestbooks",
    });
  });
});

describe("Guestbook extras", () => {
  /** `count` looks, each with its own hair colour, so that who kept what can be told. */
  const looks = (count: number, from = 0) =>
    Array.from({ length: count }, (_, i) =>
      validateAvatar({ ...AVATAR, hairColor: `#${(from + i).toString(16).padStart(6, "0")}` }),
    );
  type GuestRow = { id: number; nickname: string; table_no: number; token_hash: string; consent_dt?: number };
  const extraRows = (db: KnexSqlUtilities) => db.find<GuestRow>("tb_guestbook_guest", { table_no: EXTRA_TABLE_NO });
  const hairOf = async (service: GuestbookService, wallKey: string) =>
    (await service.wall(wallKey)).guests.filter((g) => !g.nickname).map((g) => g.avatar.hairColor);

  test("the list is the number wanted: those there keep their looks, surplus go newest first", async () => {
    const { db, service, admin, event, join, wall } = await setup();
    const { guest } = await join("Ann");

    const added = await admin.setExtras(OWNER, event.id, { avatars: looks(3) });
    assert.deepEqual([added.extraCount, added.guestCount], [3, 1]);
    assert.deepEqual(await hairOf(service, event.wallKey), ["#000000", "#000001", "#000002"]);
    const joined = wall.sent.filter((m) => m.type === "guest_joined" && !m.guest.nickname);
    assert.equal(joined.length, 3);

    // the same again changes nothing, whatever the looks say
    const sent = wall.sent.length;
    await admin.setExtras(OWNER, event.id, { avatars: looks(3, 100) });
    assert.equal(wall.sent.length, sent);
    assert.deepEqual(await hairOf(service, event.wallKey), ["#000000", "#000001", "#000002"]);

    // more: only the missing ones are added, from their places in the list
    await admin.setExtras(OWNER, event.id, { avatars: looks(5, 100) });
    assert.deepEqual(await hairOf(service, event.wallKey), ["#000000", "#000001", "#000002", "#000067", "#000068"]);

    // fewer: the newest go, for good, and the walls hear of each
    const ids = (await extraRows(db)).map((row) => row.id);
    const before = wall.sent.length;
    const fewer = await admin.setExtras(OWNER, event.id, { avatars: looks(2) });
    assert.equal(fewer.extraCount, 2);
    assert.deepEqual(
      wall.sent.slice(before),
      ids
        .slice(2)
        .reverse()
        .map((guestId) => ({ type: "guest_removed", guestId })),
    );
    assert.deepEqual(
      (await extraRows(db)).map((row) => row.id),
      ids.slice(0, 2),
    );

    await admin.setExtras(OWNER, event.id, { avatars: [] });
    assert.deepEqual(await extraRows(db), []);
    assert.deepEqual(
      (await service.wall(event.wallKey)).guests.map((g) => g.id),
      [guest.id],
    );
  });

  test("an extra is not a guest: no name, no consent, not counted, not listed, not in the export", async () => {
    const { db, service, admin, event, join } = await setup();
    const { guestToken } = await join("Ann");
    await service.postMessage(guestToken, { publicText: "hi", privateText: null });
    await admin.setExtras(OWNER, event.id, { avatars: looks(2) });

    const rows = await extraRows(db);
    assert.ok(rows.every((row) => row.nickname === "" && row.consent_dt === undefined));
    assert.equal(new Set(rows.map((row) => row.token_hash)).size, 2);
    assert.equal((await admin.get(OWNER, event.id)).guestCount, 1);
    assert.deepEqual(
      (await admin.list(OWNER)).guestbooks.map((g) => [g.guestCount, g.extraCount]),
      [[1, 2]],
    );
    assert.deepEqual(
      (await admin.listGuests(OWNER, event.id)).guests.map((g) => g.nickname),
      ["Ann"],
    );
    assert.equal((await admin.exportCsv(OWNER, event.id)).trim().split("\r\n").length, 2);
  });

  test(`extras leave all ${MAX_GUESTS_TOTAL} places to guests`, async () => {
    const { admin, event, join } = await setup();
    await admin.setExtras(OWNER, event.id, { avatars: looks(MAX_EXTRAS) });
    const results = await Promise.allSettled(Array.from({ length: MAX_GUESTS_TOTAL + 1 }, () => join()));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, MAX_GUESTS_TOTAL);
    const full = await admin.get(OWNER, event.id);
    assert.deepEqual([full.guestCount, full.extraCount], [MAX_GUESTS_TOTAL, MAX_EXTRAS]);
  });

  test("asked twice at once, they are added once", async () => {
    const { admin, event } = await setup();
    await Promise.all([1, 2].map(() => admin.setExtras(OWNER, event.id, { avatars: looks(4) })));
    assert.equal((await admin.get(OWNER, event.id)).extraCount, 4);
  });

  test("only your own guestbook, and not one deleted meanwhile", async () => {
    const { admin, event } = await setup();
    const notFound = { code: "entity_not_found" };
    await assert.rejects(admin.setExtras(STRANGER, event.id, { avatars: looks(1) }), notFound);
    const [removed, added] = await Promise.allSettled([
      admin.remove(OWNER, event.id),
      admin.setExtras(OWNER, event.id, { avatars: looks(1) }),
    ]);
    assert.deepEqual([removed.status, added.status], ["fulfilled", "rejected"]);
  });

  test(`the body: a list of 0 to ${MAX_EXTRAS} allow-listed looks`, () => {
    assert.equal(validateExtrasBody({ avatars: [] }).avatars.length, 0);
    assert.equal(validateExtrasBody({ avatars: looks(MAX_EXTRAS) }).avatars.length, MAX_EXTRAS);
    for (const avatars of [undefined, 3, "x", {}, looks(MAX_EXTRAS + 1), [{ ...AVATAR, hair: "wig" }], [null]]) {
      assert.throws(() => validateExtrasBody({ avatars }), /avatar/, JSON.stringify(avatars));
    }
  });

  test("a full room's frame, guests and extras, is taken", () => {
    const positions = (count: number) => Array.from({ length: count }, (_, i) => [i + 1, 0, 0]);
    const frame = (count: number) => parseSceneFrame({ ...FULL_SCENE, v: 1, p: positions(count) });
    assert.ok(frame(MAX_GUESTS_TOTAL + MAX_EXTRAS));
    assert.equal(frame(MAX_GUESTS_TOTAL + MAX_EXTRAS + 1), null);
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
    const state = { title: "t", tableCount: 1, isOpen: true, isPaused: false };
    relay.sendSnapshot(conn, { ...state, guests: [], messages: [], recent: [] });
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

  test("the owner's reset is kept, with or without a screen open to hear it", async () => {
    const { relay, admin, service, event } = await setup();
    const recent = async () => (await service.wall(event.wallKey)).recent.map((r) => r.cue);

    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    await admin.cue(OWNER, event.id, "reset");
    relay.disconnectWalls(event.id);
    await tick();
    await service.recordPlayed(event.id, "venue", { cue: "kiss", catcherId: null, agoMs: 0 });
    await tick();
    assert.deepEqual(await admin.cue(OWNER, event.id, "reset"), { screens: 0 });
    // nothing else is: a moment nobody showed did not happen
    for (const cue of ["march", "farewell", "stop", "lights"] as const) await admin.cue(OWNER, event.id, cue);
    assert.deepEqual(await recent(), ["reset", "kiss", "reset"]);
    await assert.rejects(admin.cue(STRANGER, event.id, "reset"), { code: "entity_not_found" });
    assert.deepEqual(await recent(), ["reset", "kiss", "reset"]);
  });

  test("a screen's hush has phones stop saying what was on it, but not over and over", async () => {
    const { relay, service, event, screen, wall, advance } = await setup();
    const phone = fakeSocket();
    relay.addPhone(phone.socket, event.id, 7);
    const heard = () => phone.sent.map((m) => m.type).filter((type) => type === "hush" || type === "cue");
    const sent = wall.sent.length;

    relay.onHush(screen);
    relay.onHush(screen);
    assert.deepEqual(heard(), ["hush"]);
    advance(MIN_HUSH_MS);
    relay.onHush(screen);
    assert.deepEqual(heard(), ["hush", "hush"]);
    // it is for the phones: no screen is told anything
    assert.equal(wall.sent.length, sent);

    // a screen still loading has nothing to say
    const second = relay.addWall(fakeSocket().socket, event.id)!;
    advance(MIN_HUSH_MS);
    relay.onHush(second);
    // nor has one that phones are not following: theirs still plays
    relay.sendSnapshot(second, await service.wall(event.wallKey));
    relay.onHush(second);
    assert.deepEqual(heard(), ["hush", "hush"]);
    // nor one that has gone, after which the other is the one they follow
    relay.removeWall(screen);
    relay.onHush(screen);
    assert.deepEqual(heard(), ["hush", "hush"]);
    relay.onHush(second);
    assert.deepEqual(heard(), ["hush", "hush", "hush"]);
  });

  test("phones are told of a goodbye begun at the screen they follow, while it is news", async () => {
    const { relay, service, event, screen } = await setup();
    const phone = fakeSocket();
    relay.addPhone(phone.socket, event.id, 7);
    const heard = () => phone.sent.filter((m) => m.type === "cue");
    const second = relay.addWall(fakeSocket().socket, event.id)!;
    relay.sendSnapshot(second, await service.wall(event.wallKey));

    // nothing else a screen plays is announced, nor a goodbye it only reports long after
    relay.onPlayed(screen, "toast", 0);
    relay.onPlayed(screen, "farewell", MAX_NEWS_AGO_MS);
    relay.onPlayed(second, "farewell", 0);
    assert.deepEqual(heard(), []);
    relay.onPlayed(screen, "farewell", 0);
    assert.deepEqual(heard(), [{ type: "cue", cue: "farewell" }]);
  });

  test("a goodbye the couple picked is not said to phones again when the screen begins it", async () => {
    const { relay, event, screen, advance } = await setup();
    const phone = fakeSocket();
    relay.addPhone(phone.socket, event.id, 7);
    const heard = () => phone.sent.filter((m) => m.type === "cue").map((m) => m.cue);

    // picked, and stopped before the screen's word of having begun it has arrived
    relay.cue(event.id, "farewell");
    relay.cue(event.id, "stop");
    relay.onPlayed(screen, "farewell", 0);
    assert.deepEqual(heard(), ["farewell", "stop"]);
    // the next is the screen's own
    relay.onPlayed(screen, "farewell", 0);
    assert.deepEqual(heard(), ["farewell", "stop", "farewell"]);
    // as is one after the screen has dropped what was asked, or long after it was
    for (const gone of [() => relay.onHush(screen), () => advance(ASKED_MS)]) {
      relay.cue(event.id, "farewell");
      gone();
      const before = heard().length;
      relay.onPlayed(screen, "farewell", 0);
      assert.equal(heard().length, before + 1);
    }
  });

  test("a march-in begun at the screen is said on phones too, one the couple picked only once", async () => {
    const { relay, admin, event, screen, advance } = await setup();
    const phone = fakeSocket();
    relay.addPhone(phone.socket, event.id, 7);
    const heard = () => phone.sent.filter((m) => m.type === "cue").map((m) => m.cue);

    relay.onPlayed(screen, "march", 0);
    assert.deepEqual(heard(), ["march"]);
    // picked on the couple's phone: the phones have it from there
    await admin.cue(OWNER, event.id, "march");
    relay.onPlayed(screen, "march", 0);
    assert.equal(heard().length, 2);
    // the next is the screen's own again, and so is one long after being asked for
    relay.onPlayed(screen, "march", 0);
    await admin.cue(OWNER, event.id, "march");
    advance(ASKED_MS);
    relay.onPlayed(screen, "march", 0);
    assert.deepEqual(heard(), Array(5).fill("march"));
    // old news is not said
    relay.onPlayed(screen, "march", MAX_NEWS_AGO_MS);
    assert.equal(heard().length, 5);
  });

  test("only known moments are accepted", () => {
    assert.deepEqual(validateCueBody({ cue: "bouquet", screens: 9 }), { cue: "bouquet" });
    for (const cue of ["farewell", "reset"]) assert.deepEqual(validateCueBody({ cue }), { cue });
    for (const cue of [undefined, "", "dance ", "drop", 3, ["kiss"]]) {
      assert.throws(() => validateCueBody({ cue }), /cue/);
    }
  });

  test("while a screen says the couple are not on stage, what needs them waits for the march-in", async () => {
    const { relay, admin, event, wall, screen } = await setup();
    const phone = fakeSocket();
    relay.addPhone(phone.socket, event.id, 7);
    const cues = (of = wall) => of.sent.filter((m) => m.type === "cue").map((m) => m.cue);
    const refused = { screens: 0, refused: true };

    // an older page never says, and turns nothing down
    assert.deepEqual(await admin.cue(OWNER, event.id, "kiss"), { screens: 1 });

    relay.onStage(screen, "away");
    relay.onStage(screen, "nonsense");
    for (const cue of ["rings", "kiss", "toast", "cake", "dance", "bouquet", "photo", "finale", "farewell"] as const) {
      assert.deepEqual(await admin.cue(OWNER, event.id, cue), refused, cue);
    }
    assert.deepEqual(cues(), ["kiss"]);
    assert.deepEqual(cues(phone), ["kiss"]);
    // the screen's own controls are never turned down
    for (const cue of ["lights", "stop", "reset"] as const) {
      assert.deepEqual(await admin.cue(OWNER, event.id, cue), { screens: 1 });
    }

    // what is pressed right after the march-in is taken, before the screen has said anything
    await admin.cue(OWNER, event.id, "march");
    assert.deepEqual(await admin.cue(OWNER, event.id, "toast"), { screens: 1 });
    // and right after a reset it is not
    await admin.cue(OWNER, event.id, "reset");
    assert.deepEqual(await admin.cue(OWNER, event.id, "toast"), refused);

    relay.onStage(screen, "gone");
    assert.deepEqual(await admin.cue(OWNER, event.id, "cake"), refused);
    relay.onStage(screen, "here");
    assert.deepEqual(await admin.cue(OWNER, event.id, "cake"), { screens: 1 });
  });

  test("one screen with the couple on it, or one too old to say, is enough; with none, nothing is refused", async () => {
    const { relay, admin, event, screen } = await setup();
    const other = fakeSocket();
    const second = relay.addWall(other.socket, event.id)!;
    const loaded = { title: "t", tableCount: 1, isOpen: true, isPaused: false, guests: [], messages: [], recent: [] };
    relay.sendSnapshot(second, loaded);
    relay.onStage(screen, "away");
    assert.deepEqual(await admin.cue(OWNER, event.id, "cake"), { screens: 2 });
    relay.onStage(second, "gone");
    assert.deepEqual(await admin.cue(OWNER, event.id, "cake"), { screens: 0, refused: true });
    relay.onStage(second, "here");
    assert.deepEqual(await admin.cue(OWNER, event.id, "cake"), { screens: 2 });
    relay.disconnectWalls(event.id);
    assert.deepEqual(await admin.cue(OWNER, event.id, "cake"), { screens: 0 });
  });
});

describe("Guestbook replay", () => {
  const played = (cue: GuestbookPlayed, more: Partial<PlayedReport> = {}) => ({
    cue,
    catcherId: null,
    agoMs: 0,
    ...more,
  });
  const kept = (db: KnexSqlUtilities) =>
    db.find<{ cue: string; catcher_guest_id: number | null; created_dt: number }>("tb_guestbook_moment", {});

  test("what a screen says it played is checked like a scene", () => {
    assert.deepEqual(parsePlayedReport({ type: "played", cue: "bouquet", catcher: 4, ago: 1500 }), {
      cue: "bouquet",
      catcherId: 4,
      agoMs: 1500,
    });
    assert.deepEqual(parsePlayedReport({ cue: "lights_on" }), played("lights_on"));
    assert.deepEqual(parsePlayedReport({ cue: "stop", catcher: 0 }), played("stop"));
    assert.deepEqual(parsePlayedReport({ cue: "farewell" }), played("farewell"));
    assert.deepEqual(parsePlayedReport({ cue: "reset" }), played("reset"));
    for (const bad of [
      {},
      { cue: "lights" },
      { cue: "march " },
      { cue: "march", catcher: -1 },
      { cue: "march", catcher: "4" },
      { cue: "march", ago: -1 },
      { cue: "march", ago: Time.DAY_MS + 1 },
      { cue: "march", ago: "5" },
    ]) {
      assert.equal(parsePlayedReport(bad), null, JSON.stringify(bad));
    }
  });

  test("a screen opened again is told what has been played in the last day, the lights apart", async () => {
    const { service, event } = await setup();
    const empty = await service.wall(event.wallKey);
    assert.deepEqual(empty.recent, []);
    // the server's own clock, by which a screen tells how long ago a message was written
    assert.ok(Math.abs(Date.now() - empty.now!) < 1000);
    await service.recordPlayed(event.id, "venue", played("farewell", { agoMs: Time.DAY_MS }));
    await service.recordPlayed(event.id, "venue", played("march", { agoMs: 60_000 }));
    await service.recordPlayed(event.id, "venue", played("lights_on"));
    await service.recordPlayed(event.id, "venue", played("reset"));

    const { recent } = await service.wall(event.wallKey);
    assert.deepEqual(
      recent.map((r) => r.cue),
      ["march", "reset"],
    );
    assert.ok(recent[0].ago >= 60_000 && recent[0].ago < 61_000, String(recent[0].ago));
    assert.ok(recent[1].ago >= 0 && recent[1].ago < 1000, String(recent[1].ago));
  });

  test("it is told who joined after the last farewell began: they did not leave with the rest", async () => {
    const { db, service, event, join } = await setup();
    const newcomers = async () => (await service.wall(event.wallKey)).newcomers;
    const joinedAgo = async (nickname: string, ago: number) => {
      const { guest } = await join(nickname);
      await db.update<Record<string, unknown>>(
        "tb_guestbook_guest",
        { id: guest.id },
        { created_dt: Date.now() - ago },
      );
      return guest.id;
    };
    await joinedAgo("Ann", 120_000);
    const bo = await joinedAgo("Bo", 50_000);
    assert.deepEqual(await newcomers(), []);

    await service.recordPlayed(event.id, "venue", played("farewell", { agoMs: 90_000 }));
    assert.deepEqual(await newcomers(), [bo]);
    // of two farewells the later one counts
    await service.recordPlayed(event.id, "venue", played("farewell", { agoMs: 40_000 }));
    assert.deepEqual(await newcomers(), []);
    const cy = await joinedAgo("Cy", 1000);
    assert.deepEqual(await newcomers(), [cy]);
  });

  test("two screens playing the same make one row; a screen's own are all kept", async () => {
    const { db, service, event, join } = await setup();
    const { guest } = await join();
    await service.recordPlayed(event.id, "venue", played("bouquet", { catcherId: guest.id }));
    await service.recordPlayed(event.id, "laptop", played("bouquet"));
    // lights on, off and on again in moments: the day ends as the screens did
    for (const cue of ["lights_on", "lights_off", "lights_on"] as const) {
      await service.recordPlayed(event.id, "venue", played(cue));
      await service.recordPlayed(event.id, "laptop", played(cue));
    }
    // a late report of the same time is the same; one of an earlier time is not, nor is a stranger a catcher
    await service.recordPlayed(event.id, "laptop", played("lights_off", { agoMs: 1000 }));
    await service.recordPlayed(event.id, "laptop", played("kiss", { catcherId: 999, agoMs: 60_000 }));
    const rows = await kept(db);
    assert.deepEqual(
      rows.map((r) => [r.cue, r.catcher_guest_id]),
      [
        ["bouquet", guest.id],
        ["lights_on", null],
        ["lights_off", null],
        ["lights_on", null],
        ["kiss", null],
      ],
    );
    assert.ok(Date.now() - rows[4].created_dt >= 60_000);
  });

  test(`a guestbook keeps at most ${MAX_RECORDED_MOMENTS} of them in a day, however old they say they are`, async () => {
    const { db, admin, service, event } = await setup();
    const old = played("toast", { agoMs: Time.DAY_MS });
    for (let i = 0; i <= MAX_RECORDED_MOMENTS; i++) await service.recordPlayed(event.id, "venue", old);
    assert.equal((await kept(db)).length, MAX_RECORDED_MOMENTS);
    await service.recordPlayed(event.id, "venue", played("finale"));
    assert.equal((await kept(db)).length, MAX_RECORDED_MOMENTS);
    // but never what the owner asks for, which the page says is done
    await admin.cue(OWNER, event.id, "reset");
    assert.equal((await kept(db)).at(-1)!.cue, "reset");
    await db.delete<Record<string, unknown>>("tb_guestbook_moment", { cue: "reset" });
    // a day later there is room again: what was rehearsed or thrown at it does not shut the wedding out
    const earlier = { reported_dt: Date.now() - Time.DAY_MS - 1 };
    await db.update<Record<string, unknown>>("tb_guestbook_moment", { event_id: event.id }, earlier);
    await service.recordPlayed(event.id, "venue", played("finale"));
    assert.equal((await kept(db)).length, MAX_RECORDED_MOMENTS + 1);
  });

  test("the owner's reset takes the place the screen gives it, after what the screen did first", async () => {
    const { db, admin, service, event } = await setup();
    const rows = async () => (await service.wall(event.wallKey)).recent.map((r) => r.cue);
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

    // asked for while the screen's word of the kiss was still on its way
    await admin.cue(OWNER, event.id, "reset");
    await tick();
    await service.recordPlayed(event.id, "venue", played("kiss"));
    await tick();
    await service.recordPlayed(event.id, "venue", played("reset"));
    await service.recordPlayed(event.id, "laptop", played("reset"));
    assert.deepEqual(await rows(), ["kiss", "reset"]);
    assert.equal((await kept(db)).length, 2);

    // one the screen says it did before the owner's is another, and so is one long after
    await service.recordPlayed(event.id, "laptop", played("reset", { agoMs: 60_000 }));
    assert.deepEqual(await rows(), ["reset", "kiss", "reset"]);
    const long = { created_dt: Date.now() - SAME_MOMENT_MS };
    await db.update<Record<string, unknown>>("tb_guestbook_moment", { event_id: event.id }, long);
    await service.recordPlayed(event.id, "venue", played("reset"));
    assert.equal((await kept(db)).length, 4);
  });

  test("a reset pressed over and over with nothing played between stays one row", async () => {
    const { db, admin, service, event } = await setup();
    const reset = () => admin.cue(OWNER, event.id, "reset");
    const cues = async () => (await kept(db)).map((r) => r.cue);
    for (let i = 0; i < 20; i++) await reset();
    assert.deepEqual(await cues(), ["reset"]);
    // something played since: the next one is another
    await new Promise((resolve) => setTimeout(resolve, 5));
    await service.recordPlayed(event.id, "venue", played("kiss"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await reset();
    await reset();
    assert.deepEqual(await cues(), ["reset", "kiss", "reset"]);
    // and so is one from long before, whose own day keeps it
    const earlier = { created_dt: Date.now() - Time.HOUR_MS - 1 };
    await db.update<Record<string, unknown>>("tb_guestbook_moment", { id: 3 }, earlier);
    await db.update<Record<string, unknown>>("tb_guestbook_moment", { id: 2 }, { created_dt: earlier.created_dt - 1 });
    await db.update<Record<string, unknown>>("tb_guestbook_moment", { id: 1 }, { created_dt: earlier.created_dt - 2 });
    await reset();
    assert.equal((await kept(db)).length, 4);
  });

  test(`a screen is told of the latest ${MAX_RECORDED_MOMENTS} only, however long the day's log`, async () => {
    const { db, service, event } = await setup();
    const start = Date.now() - Time.HOUR_MS;
    for (let i = 0; i < MAX_RECORDED_MOMENTS + 5; i++) {
      await db.insert("tb_guestbook_moment", {
        event_id: event.id,
        cue: i < MAX_RECORDED_MOMENTS + 4 ? "toast" : "reset",
        record_status: RecordStatus.ACTIVE,
        created_dt: start + i,
        reported_dt: start + i,
      });
    }
    const { recent } = await service.wall(event.wallKey);
    assert.equal(recent.length, MAX_RECORDED_MOMENTS);
    assert.equal(recent.at(-1)!.cue, "reset");
    assert.ok(recent[0].ago > recent[1].ago, "oldest first");
  });

  test("a screen reports all it kept while offline at once, then a few a minute", () => {
    let time = 0;
    const relay = new GuestbookRelay(() => time);
    const screen = relay.addWall(fakeSocket().socket, 1)!;
    const take = (n: number) => Array.from({ length: n }, () => relay.allowPlayed(screen)).filter(Boolean).length;
    assert.equal(take(600), PLAYED_BURST);
    time += PLAYED_REFILL_MS - 1;
    assert.equal(take(5), 0);
    time += 1;
    assert.equal(take(5), 1);
    // "play all" again and again: no moment is shorter than the refill
    for (let i = 0; i < 200; i++) {
      time += 6000;
      assert.equal(relay.allowPlayed(screen), true, `moment ${i}`);
    }
    time += Time.DAY_MS;
    assert.equal(take(600), PLAYED_BURST);
    assert.equal(relay.allowPlayed(relay.addWall(fakeSocket().socket, 1)!), true);
  });

  test("it shows what a wall may, with when, to the owner alone", async () => {
    const { service, admin, event, join } = await setup();
    const ann = await join("Ann");
    const bo = await join("Bo");
    await admin.setExtras(OWNER, event.id, { avatars: [validateAvatar(AVATAR)] });
    await service.postMessage(ann.guestToken, { publicText: "Congrats", privateText: SECRET_NOTE });
    await service.postMessage(ann.guestToken, { publicText: null, privateText: SECRET_NOTE });
    await service.postMessage(ann.guestToken, { publicText: "Hidden one", privateText: null });
    await service.postMessage(bo.guestToken, { publicText: "From Bo", privateText: null });
    await admin.setHidden(OWNER, event.id, 3, true);
    await service.recordPlayed(event.id, "venue", played("bouquet", { catcherId: bo.guest.id }));
    await admin.removeGuest(OWNER, event.id, bo.guest.id);

    const replay = await admin.replay(OWNER, event.id);
    assert.deepEqual(
      replay.guests.map((g) => [g.nickname, typeof g.createdAt]),
      [
        ["Ann", "number"],
        ["", "number"],
      ],
    );
    assert.deepEqual(
      replay.messages.map((m) => m.publicText),
      ["Congrats"],
    );
    assert.deepEqual(
      replay.moments.map((m) => [m.cue, m.catcherId]),
      [["bouquet", null]],
    );
    assert.equal(replay.title, "A & B");
    const everything = JSON.stringify(replay);
    assert.ok(!everything.includes(SECRET_NOTE) && !everything.includes("private"));
    await assert.rejects(admin.replay(STRANGER, event.id), { code: "entity_not_found" });
  });

  test("its secret notes: of guests who agreed to it and are still there, never hidden or deleted ones", async () => {
    const { db, service, admin, event, join } = await setup();
    const agreed = async (nickname: string, version: string | null) => {
      const joined = await join(nickname);
      // set by hand: a join takes no version that is still to come, whatever day the test runs
      await db.update<Record<string, unknown>>(
        "tb_guestbook_guest",
        { id: joined.guest.id },
        { consent_version: version },
      );
      return joined;
    };
    const ann = await agreed("Ann", REPLAY_NOTES_CONSENT_VERSION);
    const bo = await agreed("Bo", "2027-03-01");
    const early = await agreed("Early", "2026-12-27");
    const unknown = await agreed("Unknown", null);
    const gone = await agreed("Gone", REPLAY_NOTES_CONSENT_VERSION);
    const left = await agreed("Left", REPLAY_NOTES_CONSENT_VERSION);
    const post = (who: { guestToken: string }, publicText: string | null, privateText: string | null) =>
      service.postMessage(who.guestToken, { publicText, privateText });

    await post(ann, null, "from Ann");
    await post(bo, "For all to see", "with a message");
    await post(bo, "No note here", null);
    await post(early, null, "agreed to the earlier policy");
    await post(unknown, null, "no consent on record");
    const hidden = (await post(ann, null, "hidden note")).message.id;
    const deleted = (await post(ann, null, "deleted note")).message.id;
    await post(gone, null, "removed with its guest");
    await post(left, null, "its guest is gone, the row is not");
    await admin.setHidden(OWNER, event.id, hidden, true);
    await admin.deleteMessage(OWNER, event.id, deleted);
    await admin.removeGuest(OWNER, event.id, gone.guest.id);
    await db.update<Record<string, unknown>>("tb_guestbook_guest", { id: left.guest.id }, { record_status: "D" });

    const { notes } = await admin.replayNotes(OWNER, event.id, unlocked(OWNER, event.id, EMAILS[OWNER]));
    assert.deepEqual(
      notes.map((n) => [n.guestId, n.nickname, n.text]),
      [
        [ann.guest.id, "Ann", "from Ann"],
        [bo.guest.id, "Bo", "with a message"],
      ],
    );
    assert.deepEqual(Object.keys(notes[0]).sort(), ["createdAt", "guestId", "id", "nickname", "text"]);
    assert.equal(typeof notes[0].createdAt, "number");

    // the day itself still carries none of them
    const day = JSON.stringify(await admin.replay(OWNER, event.id));
    for (const note of notes) assert.ok(!day.includes(note.text), note.text);
    assert.ok(!day.includes("private"));

    await admin.setHidden(OWNER, event.id, hidden, false);
    assert.equal((await admin.replayNotes(OWNER, event.id, unlocked(OWNER, event.id, EMAILS[OWNER]))).notes.length, 3);
    await assert.rejects(admin.replayNotes(STRANGER, event.id), { code: "entity_not_found" });
  });
});

/** A phone watching the room view, and what the wall does for it. */
async function watching(guests = 2) {
  const context = await setup();
  const { relay, event, join } = context;
  const joined = [];
  for (let i = 0; i < guests; i++) joined.push(await join(`Guest ${i + 1}`));
  // the screen from `setup` makes way for one with a screen id, as the wall page has
  for (const conn of (relay as any).rooms.get(event.id).walls) relay.removeWall(conn);
  const wall = fakeSocket();
  const first = relay.addWall(wall.socket, event.id, "venue")!;
  relay.sendSnapshot(first, await context.service.wall(event.wallKey));
  const phone = fakeSocket();
  const phoneConn = relay.addPhone(phone.socket, event.id, joined[0]!.guest.id)!;
  const scene = (frame: object) => relay.onScene(first, { type: "scene", v: 1, ...frame });
  const full = (frame: object = {}) =>
    scene({
      full: true,
      size: [1920, 1080],
      p: joined.map(({ guest }, i) => [guest.id, 1000 * (i + 1), 5000]),
      moment: ["", 0, 0],
      evening: false,
      notes: [],
      ...frame,
    });
  const rooms = (socket = phone) => socket.sent.filter((m) => m.type.startsWith("room"));
  const last = (socket = phone) => rooms(socket).at(-1);
  return { ...context, joined, wall, first, phone, phoneConn, scene, full, rooms, last };
}

/** A wall ready to be asked, with its own socket. */
async function addScreen(
  { relay, service, event }: Awaited<ReturnType<typeof setup>>,
  screenId: string | null,
  off = false,
) {
  const wall = fakeSocket();
  const conn = relay.addWall(wall.socket, event.id, screenId, off)!;
  relay.sendSnapshot(conn, await service.wall(event.wallKey));
  const told = () => wall.sent.filter((m) => m.type === "report");
  const reports = () => told().map((m) => m.on);
  const followed = () => told().at(-1)?.lead ?? true;
  const scene = (frame: object) => relay.onScene(conn, { type: "scene", v: 1, ...frame });
  return { wall, conn, reports, followed, scene };
}

const FULL_SCENE = { full: true, size: [1280, 720], p: [], moment: ["", 0, 0], evening: false, notes: [] };

describe("Guestbook room view", () => {
  test("a wall is asked to report only while a phone is watching", async () => {
    const { relay, wall, phoneConn } = await watching();
    const reports = () => wall.sent.filter((m) => m.type === "report").map((m) => m.on);
    assert.deepEqual(reports(), []);
    relay.onWatch(phoneConn, true);
    assert.deepEqual(reports(), [true]);
    relay.onWatch(phoneConn, "yes");
    relay.onWatch(phoneConn, true);
    assert.deepEqual(reports(), [true]);
    relay.onWatch(phoneConn, false);
    assert.deepEqual(reports(), [true, false]);
    relay.onWatch(phoneConn, true);
    relay.removePhone(phoneConn);
    assert.deepEqual(reports(), [true, false, true, false]);
  });

  test("a full picture, then only what changed, with the words added by the server", async () => {
    const { service, relay, joined, phone, phoneConn, scene, full, last, advance } = await watching();
    const [a, b] = joined.map((j) => j.guest.id);
    await service.postMessage(joined[0]!.guestToken, { publicText: "Congrats", privateText: SECRET_NOTE });
    relay.onWatch(phoneConn, true);
    // nothing to add to yet
    scene({ p: [[a, 1, 1]] });
    assert.equal(last(phone), undefined);
    full({ notes: [[1, 0, 9000]], moment: ["kiss", 500, 0] });
    assert.deepEqual(last(phone), {
      type: "room",
      full: true,
      v: 1,
      size: [1920, 1080],
      guests: joined.map((j) => j.guest),
      p: [
        [a, 1000, 5000],
        [b, 2000, 5000],
      ],
      moment: ["kiss", 500, 0],
      evening: false,
      notes: [[1, a, "Congrats", 0, 9000]],
    });
    advance(300);
    scene({ p: [[b, 2300, 5000, 2500]] });
    assert.deepEqual(last(phone), { type: "room", v: 1, p: [[b, 2300, 5000, 2500]] });
    advance(300);
    scene({});
    assert.deepEqual(last(phone), { type: "room", v: 1 });
  });

  test("a late phone is told what is left of each thing, and gets one full picture per 2 s", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const context = await watching();
      const { service, relay, joined, phone, phoneConn, full, rooms, last, advance, event } = context;
      const a = joined[0]!.guest.id;
      await service.postMessage(joined[0]!.guestToken, { publicText: "Congrats", privateText: null });
      relay.onWatch(phoneConn, true);
      full({ p: [[a, 1, 2, 2500, 600]], notes: [[1, 1, 9000]], moment: ["cake", 1000, 0], evening: true });
      advance(700);

      const late = fakeSocket();
      relay.onWatch(relay.addPhone(late.socket, event.id, joined[1]!.guest.id)!, true);
      const picture = last(late);
      assert.equal(picture.full, true);
      assert.deepEqual(picture.p, [[a, 1, 2, 1800]]);
      assert.deepEqual(picture.moment, ["cake", 1700, 0]);
      assert.equal(picture.evening, true);
      assert.deepEqual(picture.notes, [[1, a, "Congrats", 1, 8300]]);

      // asking again at once: the extra one is held back, not dropped
      advance(100);
      relay.onWatch(phoneConn, true);
      assert.equal(rooms(phone).filter((m) => m.full).length, 1);
      advance(1200);
      mock.timers.tick(1200);
      assert.equal(rooms(phone).filter((m) => m.full).length, 2);
      assert.equal(last(phone).full, true);
    } finally {
      mock.timers.reset();
    }
  });

  test("scenes are forwarded at most 5 times a second, and what comes faster is not lost", async () => {
    const { relay, joined, phoneConn, scene, full, rooms, last, advance } = await watching();
    const [a, b] = joined.map((j) => j.guest.id);
    relay.onWatch(phoneConn, true);
    full();
    advance(2000);
    const before = rooms().length;
    for (let i = 0; i < 20; i++) scene({ p: [[i % 2 ? a : b, i, i]] });
    assert.equal(rooms().length - before, 5);
    advance(1000);
    scene({});
    assert.deepEqual(
      last().p.sort((x: number[], y: number[]) => x[0]! - y[0]!),
      [
        [a, 19, 19],
        [b, 18, 18],
      ],
    );
  });

  test("a change held back by the limit is sent once it allows, though the screen says no more", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const { relay, joined, phoneConn, scene, full, rooms, last, advance } = await watching();
      const a = joined[0]!.guest.id;
      relay.onWatch(phoneConn, true);
      full();
      advance(2000);
      const before = rooms().length;
      for (let i = 1; i <= 8; i++) scene({ p: [[a, i, i]] });
      assert.equal(rooms().length - before, 5);
      advance(999);
      mock.timers.tick(999);
      assert.equal(rooms().length - before, 5);
      advance(1);
      mock.timers.tick(1);
      assert.equal(rooms().length - before, 6);
      assert.deepEqual(last().p, [[a, 8, 8]]);
    } finally {
      mock.timers.reset();
    }
  });

  test("a slow phone is skipped and then sent the whole picture; a stuck one is cut off", async () => {
    const { relay, joined, phone, phoneConn, scene, full, rooms, last, advance } = await watching();
    const a = joined[0]!.guest.id;
    let buffered = 0;
    let terminated = 0;
    Object.defineProperty(phone.socket, "bufferedAmount", { get: () => buffered });
    phone.socket.terminate = () => void terminated++;
    relay.onWatch(phoneConn, true);
    full();
    advance(3000);
    buffered = 65 * 1024;
    const before = rooms().length;
    scene({ p: [[a, 3, 3]] });
    buffered = 10;
    scene({ p: [[a, 4, 4]] });
    assert.equal(rooms().length, before, "not until it has drained");
    buffered = 0;
    advance(3000);
    scene({ p: [[a, 5, 5]] });
    assert.equal(last().full, true);
    assert.deepEqual(last().p[0], [a, 5, 5]);
    buffered = 1024 * 1024 + 1;
    scene({ p: [[a, 6, 6]] });
    assert.equal(terminated, 1);
  });

  test("where the couple are is passed on, with only those guests who are known", async () => {
    const { relay, joined, phoneConn, scene, full, last, advance } = await watching();
    const [a] = joined.map((j) => j.guest.id);
    relay.onWatch(phoneConn, true);
    full({ stage: ["away", []] });
    assert.deepEqual(last().stage, ["away", []]);
    advance(300);
    scene({ stage: ["gone", [a, 999]] });
    assert.deepEqual(last(), { type: "room", v: 1, stage: ["gone", [a]] });
    // past the gap between whole pictures; a wall of the earlier kind says nothing of it, nor does the frame
    advance(3000);
    full();
    assert.equal(last().full, true);
    assert.equal("stage" in last(), false);
    for (const stage of ["here", ["here"], ["home", []], ["here", [0]], ["here", "1"], ["here", [], 1]]) {
      assert.equal(parseSceneFrame({ type: "scene", v: 2, stage }), null, JSON.stringify(stage));
    }
  });

  test("bad frames are ignored and the wall is kept", async () => {
    const { relay, wall, joined, phoneConn, scene, full, rooms, last, advance } = await watching();
    const a = joined[0]!.guest.id;
    relay.onWatch(phoneConn, true);
    full();
    advance(3000);
    const before = rooms().length;
    for (const bad of [
      { v: 0 },
      { v: "1" },
      { full: 1 },
      { full: true },
      { size: [99, 500] },
      { size: [500, 20_001] },
      { size: [500] },
      { p: {} },
      { p: [[a, -1, 0]] },
      { p: [[a, 0, 10_000]] },
      { p: [[a, 0.5, 0]] },
      { p: [[a, 0, 0, Infinity]] },
      { p: [[a, 0]] },
      { p: Array(MAX_GUESTS_TOTAL + MAX_EXTRAS + 1).fill([a, 0, 0]) },
      { moment: ["stop", 0, 0] },
      { moment: ["lights", 0, 0] },
      { moment: ["party", 0, 0] },
      { moment: ["kiss", -1, 0] },
      { evening: "yes" },
      { notes: [[1, 2, 0]] },
      { notes: Array(11).fill([1, 0, 0]) },
    ]) {
      scene(bad);
      assert.equal(rooms().length, before, JSON.stringify(bad).slice(0, 80));
    }
    assert.deepEqual(wall.closed, []);
    // unknown ids are left out of a good frame
    scene({ p: [[999, 1, 1]], moment: ["bouquet", 0, 999], notes: [[999, 0, 500]] });
    assert.deepEqual(last(), { type: "room", v: 1, moment: ["bouquet", 0, 999], notes: [] });
    assert.equal(parseSceneFrame({ type: "scene", v: 2, p: [[1, 0, 9999, 1, 2]] })!.v, 2);
  });

  test("no private, hidden or removed thing is ever in a phone's frame", async () => {
    const context = await watching(3);
    const { service, admin, relay, event, joined, phone, phoneConn, full, rooms, advance } = context;
    const [a, b, c] = joined.map((j) => j.guest.id);
    await service.postMessage(joined[0]!.guestToken, { publicText: "Seen", privateText: SECRET_NOTE });
    await service.postMessage(joined[1]!.guestToken, { publicText: "To be hidden", privateText: SECRET_NOTE });
    await service.postMessage(joined[2]!.guestToken, { publicText: "Gone with them", privateText: SECRET_NOTE });
    await service.postMessage(joined[0]!.guestToken, { publicText: null, privateText: SECRET_NOTE });
    relay.onWatch(phoneConn, true);
    const notes = [
      [1, 0, 9000],
      [2, 0, 9000],
      [3, 0, 9000],
      [4, 0, 9000],
    ];
    full({ notes });
    assert.deepEqual(
      phone.sent.at(-1).notes.map((n: unknown[]) => n[2]),
      ["Seen", "To be hidden", "Gone with them"],
    );

    advance(3000);
    let from = rooms().length;
    await admin.setHidden(OWNER, event.id, 2, true);
    assert.deepEqual(
      rooms()
        .at(-1)
        .notes.map((n: unknown[]) => n[0]),
      [1, 3],
    );
    assert.ok(!JSON.stringify(rooms().slice(from)).includes("To be hidden"));
    from = rooms().length;
    await admin.removeGuest(OWNER, event.id, c);
    assert.ok(rooms().some((m) => m.type === "room_gone" && m.guestId === c));
    // the wall has not caught up yet and still names them
    full({ notes });
    advance(3000);
    const late = fakeSocket();
    relay.onWatch(relay.addPhone(late.socket, event.id, b)!, true);

    const since = JSON.stringify([rooms().slice(from), late.sent]);
    for (const secret of [SECRET_NOTE, "privateText", "To be hidden", "Gone with them", "Guest 3"]) {
      assert.ok(!since.includes(secret), secret);
    }
    assert.ok(since.includes("Seen"));
    assert.ok(!JSON.stringify(phone.sent).includes(SECRET_NOTE));
    assert.deepEqual(
      late.sent.at(-1).guests.map((g: { id: number }) => g.id),
      [a, b],
    );
  });

  test("new looks and new guests reach the phones; while paused there are no notes", async () => {
    const { service, admin, relay, event, join, joined, phoneConn, full, rooms, last, advance } = await watching();
    await service.postMessage(joined[0]!.guestToken, { publicText: "Hello", privateText: null });
    relay.onWatch(phoneConn, true);
    full({ notes: [[1, 0, 9000]] });
    advance(3000);
    const newcomer = await join("Late");
    assert.deepEqual(last(), { type: "room_guest", guest: newcomer.guest });
    await service.updateAvatar(newcomer.guestToken, { avatar: validateAvatar({ ...AVATAR, hair: "bun" }) });
    assert.equal(last().guest.avatar.hair, "bun");

    await admin.update(OWNER, event.id, { isPaused: true });
    assert.deepEqual(last(), { type: "room", v: 1, notes: [] });
    full({ notes: [[1, 0, 9000]] });
    assert.deepEqual(last().notes, []);
    advance(3000);
    await admin.update(OWNER, event.id, { isPaused: false });
    assert.equal(rooms().at(-1).notes.length, 1);
  });

  test("no screen, and a screen that opens later", async () => {
    const context = await watching();
    const { relay, phoneConn, first, full, last, advance, wall } = context;
    relay.onWatch(phoneConn, true);
    full();
    advance(3000);
    relay.removeWall(first);
    assert.deepEqual(last(), { type: "room_off" });
    assert.ok(wall.sent.length);
    // it is asked at once
    const later = await addScreen(context, "later");
    assert.deepEqual(later.reports(), [true]);
    later.scene(FULL_SCENE);
    assert.equal(last().full, true);
  });

  test("a screen switched off gives up the lead, and says who phones follow", async () => {
    const context = await watching();
    const { relay, phoneConn, first, full, last, advance, rooms, wall } = context;
    const preview = () => wall.sent.filter((m) => m.type === "report");
    const venue = await addScreen(context, "other");
    // the screen that opened first leads, and the other is told that phones do not follow it
    assert.equal(venue.followed(), false);
    relay.onWatch(phoneConn, true);
    full();
    advance(3000);
    venue.scene({ off: false });
    assert.equal(venue.followed(), false, "switching on takes nothing over");

    relay.onScene(first, { type: "scene", v: 1, off: true });
    assert.deepEqual(preview().at(-1), { type: "report", on: false, lead: false });
    assert.deepEqual(venue.wall.sent.at(-1), { type: "report", on: true, lead: true });
    venue.scene(FULL_SCENE);
    assert.equal(last().size[0], 1280);

    // switched on again, it waits its turn
    advance(3000);
    relay.onScene(first, { type: "scene", v: 1, off: false });
    assert.equal(venue.followed(), true);
    assert.equal(preview().at(-1)!.lead, false);

    // the last one switched off leaves the phones without a picture, said once
    advance(3000);
    venue.scene({ off: true });
    assert.equal(preview().at(-1)!.lead, true);
    relay.onScene(first, { type: "scene", v: 1, off: true });
    assert.deepEqual(last(), { type: "room_off" });
    const offs = rooms().filter((m) => m.type === "room_off").length;
    advance(60_000);
    for (let i = 0; i < 50; i++) venue.scene({ off: i % 2 === 0 });
    assert.equal(rooms().filter((m) => m.type === "room_off").length, offs);
    venue.scene({ off: false });
    venue.scene(FULL_SCENE);
    assert.equal(last().full, true);
  });

  test("a screen that connects switched off never leads, nor takes the lead back", async () => {
    const context = await watching();
    const { relay, phoneConn, first, full, last, advance } = context;
    relay.onWatch(phoneConn, true);
    full();
    const off = await addScreen(context, "venue", true);
    assert.equal(off.followed(), false);
    assert.equal(off.reports().includes(true), false);
    // the leader reconnecting with its switch off does not reclaim
    relay.removeWall(first);
    assert.deepEqual(last(), { type: "room_off" });
    advance(3000);
    const on = await addScreen(context, "other");
    assert.deepEqual(on.reports(), [true]);
  });

  test("switching off and on cannot flood the phones or a screen that has stopped reading", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const { relay, phone, phoneConn, scene, full, rooms, wall, advance } = await watching();
      relay.onWatch(phoneConn, true);
      full();
      advance(3000);
      const reports = () => wall.sent.filter((m) => m.type === "report").length;
      let before = reports();
      const sent = rooms(phone).length;
      for (let i = 0; i < 500; i++) {
        relay.onWatch(phoneConn, false);
        relay.onWatch(phoneConn, true);
        scene({ off: true });
        scene({ off: false });
      }
      assert.ok(reports() - before <= REPORTS_PER_SECOND, `${reports() - before} reports`);
      assert.ok(rooms(phone).length - sent <= 1, `${rooms(phone).length - sent} room_off`);

      let buffered = SLOW_WALL_BYTES + 1;
      Object.defineProperty(wall.socket, "bufferedAmount", { get: () => buffered });
      advance(5000);
      before = reports();
      for (let i = 0; i < 500; i++) {
        relay.onWatch(phoneConn, false);
        relay.onWatch(phoneConn, true);
        advance(10);
        mock.timers.tick(10);
      }
      assert.equal(reports(), before, "nothing more to a screen that is not reading");
      buffered = 0;
      advance(1000);
      mock.timers.tick(1000);
      assert.equal(reports(), before + 1, "and then how things stand, once");
      assert.equal(wall.sent.at(-1).on, true);
    } finally {
      mock.timers.reset();
    }
  });

  test("a silent leader is passed over, and takes the lead back when it reconnects", async () => {
    const context = await watching();
    const { relay, phoneConn, first, full, last, advance, wall } = context;
    const reports = () => wall.sent.filter((m) => m.type === "report").map((m) => m.on);
    const second = await addScreen(context, "second");
    relay.onWatch(phoneConn, true);
    full();
    assert.deepEqual(second.reports(), [false]);
    // the other screen's frames don't count
    second.scene(FULL_SCENE);
    assert.equal(last().size[0], 1920);

    advance(12_000);
    relay.onWatch(phoneConn, true);
    assert.deepEqual(second.reports(), [false]);
    advance(1);
    relay.onAction(phoneConn, "left");
    assert.deepEqual(second.reports(), [false, true]);
    advance(2000);
    assert.deepEqual(reports(), [true, false]);
    second.scene(FULL_SCENE);
    assert.equal(last().size[0], 1280);

    relay.removeWall(first);
    const back = await addScreen(context, "venue");
    assert.deepEqual(back.reports(), [true]);
    assert.deepEqual(second.reports(), [false, true, false]);
  });

  test("a guest removed while another screen reads its snapshot is in no picture", async () => {
    const context = await watching(3);
    const { service, admin, relay, event, joined, phone, phoneConn, full, join, advance } = context;
    const gone = joined[2]!.guest.id;
    relay.onWatch(phoneConn, true);
    full();
    advance(3000);
    const second = fakeSocket();
    const conn = relay.addWall(second.socket, event.id, "second")!;
    const stale = await service.wall(event.wallKey);
    const from = phone.sent.length;
    const late = await join("Late");
    await admin.removeGuest(OWNER, event.id, gone);
    // a phone asking now is owed a picture, built as soon as one may be
    relay.onWatch(phoneConn, true);
    relay.sendSnapshot(conn, stale);
    full({ p: [] });
    const after = phone.sent.slice(from);
    const ghosts = after.filter(
      (m) => m.guest?.id === gone || (m.guests as { id: number }[] | undefined)?.some((g) => g.id === gone),
    );
    assert.deepEqual(ghosts, []);
    assert.ok(after.some((m) => m.type === "room_guest" && m.guest.id === late.guest.id));
  });

  test("a leader that drops is replaced at once, and a new wall key or deletion ends the room", async () => {
    const context = await watching();
    const { relay, event, phone, phoneConn, first, full, last } = context;
    const second = await addScreen(context, null);
    relay.onWatch(phoneConn, true);
    full();
    relay.removeWall(first);
    assert.deepEqual(second.reports(), [false, true]);
    relay.disconnectWalls(event.id);
    assert.deepEqual(last(), { type: "room_off" });
    relay.closeRoom(event.id);
    assert.deepEqual(phone.closed, [4401]);
    assert.equal(relay.roomCount, 0);
  });

  test("a phone that opens a newer socket stops counting as a watcher", async () => {
    const { relay, event, joined, wall, phoneConn } = await watching();
    relay.onWatch(phoneConn, true);
    relay.addPhone(fakeSocket().socket, event.id, joined[0]!.guest.id);
    assert.deepEqual(
      wall.sent.filter((m) => m.type === "report").map((m) => m.on),
      [true, false],
    );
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

describe("Guestbook secret notes", () => {
  /** OWNER makes it, COUPLE (another account) are the couple, and one guest has written a secret note. */
  async function theirBook() {
    const context = await setup();
    const { admin, service } = context;
    const book = await admin.create(
      OWNER,
      newBook({ title: "Mei & Jun", tableCount: 2, isOpen: true, isCouple: false, coupleEmail: EMAILS[COUPLE] }),
    );
    const guest = await service.join(
      book.joinToken,
      validateJoinBody({ nickname: "May", avatar: AVATAR, consentVersion: REPLAY_NOTES_CONSENT_VERSION }),
    );
    await service.postMessage(guest.guestToken, { publicText: "hi", privateText: SECRET_NOTE });
    const proof = unlocked(COUPLE, book.id, EMAILS[COUPLE]);
    return { ...context, book, guest, proof };
  }
  const stored = (db: KnexSqlUtilities) =>
    db.find<{ id: number; event_id: number; guest_id: number; private_text: string }>("tb_guestbook_message", {});
  const forbidden = { code: "forbidden_access" };
  const locked = { code: "notes_locked" };
  const notFound = { code: "entity_not_found" };

  test("a new guestbook needs consent and the couple's email, and keeps both", async () => {
    const { db, admin } = await setup();
    const books = () => db.count("tb_guestbook_event", {});
    const body = validateCreateBody({ title: "T", tableCount: 1, coupleEmail: "  Couple@Example.COM " });
    assert.equal(body.coupleEmail, EMAILS[COUPLE]);
    await assert.rejects(admin.create(OWNER, body), { code: "consent_required" });
    for (const coupleEmail of [undefined, "", "   ", "no-at-sign", `${"a".repeat(251)}@b.co`]) {
      assert.throws(() => validateCreateBody({ coupleEmail }), /coupleEmail/, JSON.stringify(coupleEmail));
    }
    assert.throws(() => validateCreateBody({ isCouple: "yes" }), /isCouple/);
    assert.equal(await books(), 1);

    const made = await admin.create(OWNER, { ...body, consentVersion: PRIVACY_POLICY_VERSION });
    const row = (await db.findOne<Row>("tb_guestbook_event", { id: made.id }))!;
    assert.equal(row.couple_email, EMAILS[COUPLE]);
    assert.equal(row.consent_version, PRIVACY_POLICY_VERSION);
    assert.ok((row.consent_dt as number) <= Date.now());
    // not theirs to read, so only part of the address is shown to them
    assert.deepEqual([made.isCouple, made.isCreator, made.coupleEmail], [false, true, "c*****@example.com"]);
    assert.equal((await admin.get(COUPLE, made.id)).coupleEmail, EMAILS[COUPLE]);
  });

  test("the couple's own account: its verified email, whatever was sent", async () => {
    const { db, admin } = await setup();
    const ignored = validateCreateBody(newBook({ title: "T", tableCount: 1, coupleEmail: EMAILS[STRANGER] }));
    assert.equal(ignored.coupleEmail, undefined);
    const made = await admin.create(OWNER, { ...ignored, coupleEmail: EMAILS[STRANGER] });
    assert.deepEqual([made.isCouple, made.coupleEmail], [true, EMAILS[OWNER]]);

    await db.update<Row>("tb_aa_auth_user", { id: OWNER }, { email_verified: 0 });
    await assert.rejects(admin.create(OWNER, ignored), { code: "no_verified_email" });
  });

  test("notes are stored sealed, and tied to their guestbook and guest", async () => {
    const { db, admin, book, proof, service } = await theirBook();
    const [row] = await stored(db);
    assert.match(row.private_text, /^v1:[A-Za-z0-9+/]+=*$/);
    assert.ok(!Buffer.from(row.private_text.slice(3), "base64").toString("utf8").includes(SECRET_NOTE));
    assert.notEqual(sealNote("same", 1, 1), sealNote("same", 1, 1));

    const open = () =>
      verifyUnlock(proof.unlockToken, { ...proof, userId: COUPLE, eventId: book.id, coupleEmail: EMAILS[COUPLE] })!;
    assert.equal(openNote(open(), row), SECRET_NOTE);
    assert.equal(openNote(open(), { ...row, guest_id: row.guest_id + 1 }), null);
    assert.throws(() => openNote(open(), { ...row, event_id: row.event_id + 1 }), locked);
    // nothing but a verified unlock opens one
    assert.throws(() => openNote({ eventId: book.id }, row), locked);

    // moved to another guest, or garbage: said so, never the stored text, never a failure
    for (const private_text of [sealNote(SECRET_NOTE, book.id, 99), "plain words", "v1:short"]) {
      await db.update<Row>("tb_guestbook_message", { id: row.id }, { private_text });
      const list = await admin.listMessages(COUPLE, book.id, proof);
      assert.deepEqual(
        [list.messages[0].privateText, list.messages[0].noteUnreadable, list.messages[0].hasPrivateText],
        [null, true, true],
      );
      const notes = (await admin.replayNotes(COUPLE, book.id, proof)).notes;
      assert.deepEqual([notes[0].text, notes[0].unreadable], ["", true]);
      const csv = await admin.exportCsv(COUPLE, book.id, proof);
      assert.ok(csv.includes("(can't be opened)") && !csv.includes(private_text));
    }
    assert.ok(service);
  });

  test("every read path is closed to anyone but the couple, and to the couple while locked", async () => {
    const { db, service, admin, book, guest, proof } = await theirBook();
    const [row] = await stored(db);
    const shut = async (userId: number, sent?: ReturnType<typeof unlocked>) => {
      const list = await admin.listMessages(userId, book.id, sent);
      assert.equal(list.notesUnlocked, false);
      assert.deepEqual([list.messages[0].privateText, list.messages[0].hasPrivateText], [null, true]);
      assert.equal(list.messages[0].noteUnreadable, undefined);
      const csv = await admin.exportCsv(userId, book.id, sent);
      const seen = JSON.stringify([
        list,
        csv,
        await admin.replay(userId, book.id),
        await admin.get(userId, book.id),
        await admin.list(userId),
        await admin.listGuests(userId, book.id),
      ]);
      assert.ok(!seen.includes(SECRET_NOTE) && !seen.includes(row.private_text));
    };

    // the creator: even with a token signed for them, or the couple's sent as their own
    for (const sent of [undefined, unlocked(OWNER, book.id, EMAILS[COUPLE]), proof]) {
      await shut(OWNER, sent);
      await assert.rejects(admin.replayNotes(OWNER, book.id, sent), forbidden);
    }
    await assert.rejects(admin.sendNotesCode(OWNER, book.id, signedIn(OWNER)), forbidden);
    await assert.rejects(admin.unlockNotes(OWNER, book.id, "123456", signedIn(OWNER)), forbidden);

    // the couple without an unlock that holds for this account, session, guestbook and email
    const wrong = [
      undefined,
      signedIn(COUPLE),
      { ...signedIn(COUPLE), unlockToken: "forged" },
      { ...proof, sessionToken: "another sign-in" },
      // the creator's unlock, sent by the couple: the request names the couple's own account
      { ...unlocked(OWNER, book.id, EMAILS[COUPLE]), ...signedIn(COUPLE) },
      unlocked(COUPLE, book.id + 1, EMAILS[COUPLE]),
      unlocked(COUPLE, book.id, EMAILS[STRANGER]),
      {
        ...signedIn(COUPLE),
        unlockToken: signToken({
          id: externalIdOf(COUPLE),
          username: "c",
          system: "fndom",
          roles: [],
          lastLoggedInDt: 1,
        }),
      },
    ];
    for (const sent of wrong) {
      await shut(COUPLE, sent);
      await assert.rejects(admin.replayNotes(COUPLE, book.id, sent), locked);
    }

    // guests, screens and sockets never carry it either way
    const shown = JSON.stringify([await service.me(guest.guestToken), await service.wall(book.wallKey)]);
    assert.ok(!shown.includes(SECRET_NOTE) && !shown.includes(row.private_text));

    // the key to it all: unlocked, the couple read it everywhere
    assert.equal((await admin.listMessages(COUPLE, book.id, proof)).messages[0].privateText, SECRET_NOTE);
    assert.ok((await admin.exportCsv(COUPLE, book.id, proof)).includes(SECRET_NOTE));
    assert.equal((await admin.replayNotes(COUPLE, book.id, proof)).notes[0].text, SECRET_NOTE);
  });

  test("an unlock lasts 30 minutes", async () => {
    const { admin, book, proof } = await theirBook();
    mock.timers.enable({ apis: ["Date"], now: Date.now() + UNLOCK_TTL_MS + 2000 });
    try {
      await assert.rejects(admin.replayNotes(COUPLE, book.id, proof), locked);
      assert.equal((await admin.listMessages(COUPLE, book.id, proof)).notesUnlocked, false);
    } finally {
      mock.timers.reset();
    }
  });

  test("once the creator has no account, the couple own the guestbook, deleting included", async () => {
    const { db, admin, book } = await theirBook();
    const flags = async (id: number) => {
      const { isCreator, canDelete } = await admin.get(id, book.id);
      return [isCreator, canDelete];
    };
    assert.deepEqual(await flags(OWNER), [true, true]);
    assert.deepEqual(await flags(COUPLE), [false, false]);
    await assert.rejects(admin.remove(COUPLE, book.id), forbidden);

    await db.update<Row>("tb_aa_auth_user", { id: OWNER }, { record_status: RecordStatus.DELETED });
    assert.deepEqual(await flags(COUPLE), [false, true]);
    assert.deepEqual(
      (await admin.list(COUPLE)).guestbooks.map((g) => [g.isCreator, g.canDelete]),
      [[false, true]],
    );
    await assert.rejects(admin.remove(STRANGER, book.id), notFound);
    // only an address the account has proven to be its own
    await db.update<Row>("tb_aa_auth_user", { id: COUPLE }, { email_verified: 0 });
    await assert.rejects(admin.remove(COUPLE, book.id), notFound);

    // a couple who sign up later, with that address
    const later = await db.insert<Row, Row>("tb_aa_auth_user", {
      email: EMAILS[COUPLE],
      email_verified: 1,
      record_status: RecordStatus.ACTIVE,
    });
    assert.deepEqual(await flags(later.id as number), [false, true]);
    await admin.remove(later.id as number, book.id);
    await assert.rejects(admin.get(later.id as number, book.id), notFound);
  });

  test("the couple join in by their verified email: all but deleting; strangers get nothing", async () => {
    const { db, admin, book } = await theirBook();
    const listed = (await admin.list(COUPLE)).guestbooks;
    assert.deepEqual(
      listed.map((g) => [g.id, g.isCreator]),
      [[book.id, false]],
    );
    assert.equal((await admin.update(COUPLE, book.id, { title: "Ours" })).title, "Ours");
    assert.ok(await admin.rotateWallKey(COUPLE, book.id));
    await admin.setHidden(COUPLE, book.id, 1, true);
    await admin.cue(COUPLE, book.id, "lights");
    await assert.rejects(admin.remove(COUPLE, book.id), forbidden);
    await assert.rejects(admin.get(STRANGER, book.id), notFound);
    await assert.rejects(admin.remove(STRANGER, book.id), notFound);

    // the creation limit counts only what the account made
    for (let i = 0; i < MAX_GUESTBOOKS_PER_USER; i++) {
      await admin.create(COUPLE, newBook({ title: "Mine", tableCount: 1 }));
    }
    assert.equal((await admin.list(COUPLE)).guestbooks.length, MAX_GUESTBOOKS_PER_USER + 1);

    // an address nobody has proven to own opens nothing
    await db.update<Row>("tb_aa_auth_user", { id: COUPLE }, { email_verified: 0 });
    await assert.rejects(admin.get(COUPLE, book.id), notFound);
    await db.update<Row>("tb_aa_auth_user", { id: COUPLE }, { email_verified: 1, email: " Couple@Example.com " });
    assert.ok(await admin.get(COUPLE, book.id));

    await admin.remove(OWNER, book.id);
    await assert.rejects(admin.get(COUPLE, book.id), notFound);
  });

  test("the couple's email: anyone managing may change it until the first note, then only the couple", async () => {
    const { db, service, admin } = await setup();
    const book = await admin.create(
      OWNER,
      newBook({ title: "T", tableCount: 1, isOpen: true, isCouple: false, coupleEmail: "typo@example.com" }),
    );
    assert.equal((await admin.get(OWNER, book.id)).canChangeCoupleEmail, true);
    await admin.setCoupleEmail(OWNER, book.id, { coupleEmail: EMAILS[COUPLE] });
    await assert.rejects(admin.setCoupleEmail(STRANGER, book.id, { coupleEmail: EMAILS[STRANGER] }), notFound);

    const { guestToken } = await service.join(
      book.joinToken,
      validateJoinBody({ nickname: "May", avatar: AVATAR, consentVersion: PRIVACY_POLICY_VERSION }),
    );
    await service.postMessage(guestToken, { publicText: null, privateText: SECRET_NOTE });
    // deleting it, or removing its guest, does not open the door again
    await admin.removeGuest(OWNER, book.id, 1);
    const view = await admin.get(OWNER, book.id);
    assert.deepEqual([view.canChangeCoupleEmail, view.hasHadSecretNote], [false, true]);
    await assert.rejects(admin.setCoupleEmail(OWNER, book.id, { coupleEmail: EMAILS[OWNER] }), forbidden);
    await assert.rejects(admin.setCoupleEmail(COUPLE, book.id, { coupleEmail: EMAILS[STRANGER] }), locked);

    const proof = unlocked(COUPLE, book.id, EMAILS[COUPLE]);
    await admin.setCoupleEmail(COUPLE, book.id, { coupleEmail: EMAILS[STRANGER] }, proof);
    assert.equal((await db.findOne<Row>("tb_guestbook_event", { id: book.id }))!.couple_email, EMAILS[STRANGER]);
    // the old couple are out, and their unlock with them
    await assert.rejects(admin.replayNotes(COUPLE, book.id, proof), notFound);
    await assert.rejects(admin.replayNotes(STRANGER, book.id, proof), locked);
  });

  test("a change of email sent while the first note is being written does not get in ahead", async () => {
    const { db, service, admin, event, join } = await setup();
    const { guestToken } = await join();
    const insert = db.insert.bind(db);
    db.insert = (async (...args: Parameters<typeof insert>) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return insert(...args);
    }) as typeof db.insert;
    await db.update<Row>("tb_guestbook_event", { id: event.id }, { user_id: STRANGER });
    const [, change] = await Promise.allSettled([
      service.postMessage(guestToken, { publicText: null, privateText: SECRET_NOTE }),
      new Promise((resolve) => setImmediate(resolve)).then(() =>
        admin.setCoupleEmail(STRANGER, event.id, { coupleEmail: EMAILS[STRANGER] }),
      ),
    ]);
    assert.equal(change.status, "rejected");
  });

  test("without the key, public messages work, notes are refused, and nothing breaks", async () => {
    const { admin, service, book, guest, proof } = await theirBook();
    const key = process.env[NOTE_KEY_ENV];
    try {
      for (const bad of [undefined, "short", "z".repeat(64)]) {
        if (bad === undefined) delete process.env[NOTE_KEY_ENV];
        else process.env[NOTE_KEY_ENV] = bad;
        await assert.rejects(service.postMessage(guest.guestToken, { publicText: null, privateText: "x" }), {
          code: "notes_unavailable",
        });
        assert.equal((await admin.listMessages(COUPLE, book.id, proof)).messages[0].noteUnreadable, true);
      }
      assert.ok(await service.postMessage(guest.guestToken, { publicText: "still works", privateText: null }));
    } finally {
      process.env[NOTE_KEY_ENV] = key;
    }
  });

  test("the code: emailed to the couple, hashed, one a minute, ten minutes, five tries", async () => {
    const { db, relay, book } = await theirBook();
    await db.update<Row>("tb_guestbook_event", { id: book.id }, { title: '<b>"Us"</b>' });
    let now = 1_000_000;
    let next = 111_110;
    const codes = new NoteCodes({ devBypass: false, generateCode: () => String(++next), now: () => now });
    const admin = new GuestbookAdminService(db, relay, codes);
    const sent: { to: unknown; html?: string; subject: string }[] = [];
    let broken = false;
    const mail = mock.method(MailerUtilities, "sendMail", async (options: (typeof sent)[number]) => {
      if (broken) throw new Error("smtp down");
      sent.push(options);
    });
    const send = () => admin.sendNotesCode(COUPLE, book.id, signedIn(COUPLE));
    const unlock = (code: string, sessionToken = "session") =>
      admin.unlockNotes(COUPLE, book.id, code, signedIn(COUPLE, sessionToken));
    try {
      assert.deepEqual(await send(), { sent: true, resendInSeconds: 60 });
      assert.equal(sent[0].to, EMAILS[COUPLE]);
      assert.ok(sent[0].html!.includes("&lt;b&gt;&quot;Us&quot;&lt;/b&gt;") && !sent[0].html!.includes('<b>"'));
      assert.ok(sent[0].html!.includes("https://wedding.awense.com/privacy"));
      await assert.rejects(send(), { code: "step_up_cooldown" });
      await assert.rejects(unlock("111111", "another sign-in"), { code: "code_expired" });
      await assert.rejects(unlock("000000"), { code: "invalid_step_up_code" });

      const { token, expiresInSeconds } = await unlock("111111");
      assert.equal(expiresInSeconds, 1800);
      const proof = { ...signedIn(COUPLE), unlockToken: token };
      assert.equal((await admin.listMessages(COUPLE, book.id, proof)).messages[0].privateText, SECRET_NOTE);
      // used up, and the dev code is refused where there is no bypass
      await assert.rejects(unlock("111111"), { code: "code_expired" });

      now += NOTES_CODE_COOLDOWN_MS;
      await send();
      for (let i = 0; i < 4; i++) await assert.rejects(unlock("000000"), { code: "invalid_step_up_code" });
      await assert.rejects(unlock("000000"), { code: "max_verify_attempts" });
      await assert.rejects(unlock("111112"), { code: "max_verify_attempts" });

      now += NOTES_CODE_COOLDOWN_MS;
      await send();
      now += NOTES_CODE_TTL_MS + 1;
      await assert.rejects(unlock("111113"), { code: "code_expired" });

      // one that could not be sent leaves the one before as it was
      await send();
      now += NOTES_CODE_COOLDOWN_MS;
      broken = true;
      await assert.rejects(send(), { code: "step_up_send_failed" });
      assert.ok(await unlock("111114"));
    } finally {
      mail.mock.restore();
    }
  });

  test("over HTTP: the header unlocks, and a locked read is 403, never 401", async () => {
    const { db, relay, book, proof } = await theirBook();
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      const id = Number(req.headers["x-user"]);
      req.user = { id, externalId: externalIdOf(id), username: "u", system: "s", roles: [], lastLoggedInDt: null };
      req.cookies = { jwt_token: "session" };
      next();
    });
    app.use(createGuestbookAdminController(db, relay, new NoteCodes({ devBypass: true })), ErrorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events/${book.id}`;
    const call = async (path: string, extra: Record<string, string> = {}, body?: unknown) => {
      const res = await fetch(url + path, {
        method: body ? "POST" : "GET",
        headers: { "x-user": String(COUPLE), "Content-Type": "application/json", ...extra },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, text: await res.text() };
    };
    try {
      for (const path of ["/messages", "/export", "/replay"]) {
        assert.ok(!(await call(path)).text.includes(SECRET_NOTE), path);
      }
      assert.equal((await call("/replay/notes")).status, 403);
      for (const path of ["/messages", "/export", "/replay/notes"]) {
        const res = await call(path, { "X-Guestbook-Unlock": proof.unlockToken });
        assert.ok(res.status === 200 && res.text.includes(SECRET_NOTE), path);
      }
      assert.equal((await call("/notes/code", {}, {})).status, 200);
      const unlockedBy = await call("/notes/unlock", {}, { code: "111111" });
      const { data } = JSON.parse(unlockedBy.text) as { data: { token: string } };
      assert.equal((await call("/replay/notes", { "X-Guestbook-Unlock": data.token })).status, 200);
      assert.equal((await call("/notes/unlock", {}, { code: "12" })).status, 400);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("the list holds only what would open, however loosely the database matches emails", async () => {
    const { db, admin, book } = await theirBook();
    const find = db.find.bind(db);
    // as an accent-insensitive collation would: the row's email only looks like the account's
    mock.method(db, "find", async (table: string, where: Record<string, unknown>) => {
      if (!("couple_email" in where)) return find(table, where);
      const rows = await find<Record<string, unknown>>(table, { record_status: "A" });
      return rows.map((row) => ({ ...row, couple_email: `\u00e9${String(row.couple_email).slice(1)}` }));
    });
    assert.deepEqual((await admin.list(STRANGER)).guestbooks, []);
    assert.ok((await admin.list(OWNER)).guestbooks.some((one) => one.id === book.id));
    mock.restoreAll();
  });

  test("the migration refuses to delete anything without the key", async () => {
    const ran: string[] = [];
    const knex = { raw: async (sql: string) => void ran.push(sql.trim().split("\n")[0]) } as never;
    const key = process.env[NOTE_KEY_ENV];
    try {
      delete process.env[NOTE_KEY_ENV];
      await assert.rejects(migrateNotes(knex), /GUESTBOOK_NOTE_KEY/);
      assert.deepEqual(ran, []);
    } finally {
      process.env[NOTE_KEY_ENV] = key;
    }
    await migrateNotes(knex);
    assert.deepEqual(ran.slice(0, 4), [
      "DELETE FROM tb_guestbook_moment",
      "DELETE FROM tb_guestbook_message",
      "DELETE FROM tb_guestbook_guest",
      "DELETE FROM tb_guestbook_event",
    ]);
    assert.ok(ran.slice(4).every((sql) => sql.startsWith("ALTER TABLE")));
  });
});

describe("Guestbook paths", () => {
  test("a join token never reaches the log", () => {
    assert.equal(sanitizePath("/guestbook/join/abc123?table=1"), "/guestbook/join/[Redacted]");
  });
});

describe("Guestbook HTTP + WebSockets", () => {
  let server: http.Server;
  let base: string;
  let port: number;
  let context: Awaited<ReturnType<typeof setup>>;
  const closers: (() => void)[] = [];
  const lines: string[] = [];

  before(async () => {
    for (const level of ["info", "warn", "error"] as const) {
      mock.method(logger, level, (_tag: string, message: string) => lines.push(message));
    }
    mock.method(logger, "request", (_level: string, status: number, line: string) => lines.push(`${status} ${line}`));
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

  test("join over HTTP: not globally rate limited, token and note never logged", async () => {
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
      cookie = `jwt_token=${signToken({ id: externalIdOf(1), username: "host", system: "fndom", roles: [], lastLoggedInDt: 1 })}`;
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
    const owners = ["", "/1", "/1/messages", "/1/export", "/1/replay", "/1/replay/notes"].map((p) => `/events${p}`);
    for (const path of ["/events/1/couple-email", "/events/1/notes/code", "/events/1/notes/unlock"]) {
      const res = await fetch(`${base}/guestbook/admin${path}`, { method: "POST", headers: headers(), body: "{}" });
      assert.equal(res.status, 401, path);
    }
    for (const path of owners) {
      assert.equal((await fetch(`${base}/guestbook/admin${path}`, { headers: headers() })).status, 401, path);
    }
    const res = await fetch(`${base}/guestbook/admin/events`, { method: "POST", headers: headers(), body: "{}" });
    assert.equal(res.status, 401);
  });

  test(`the longest list of ${MAX_EXTRAS} extras fits under the body limit`, async () => {
    const previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "guestbook-test-secret";
    const token = signToken({
      id: externalIdOf(OWNER),
      username: "host",
      system: "fndom",
      roles: [],
      lastLoggedInDt: 1,
    });
    const user = mock.method(mysqlDb, "findOne", async () => ({
      id: OWNER,
      external_id: externalIdOf(OWNER),
      token,
      roles: "[]",
    }));
    const longest = {
      ...AVATAR,
      hair: "ponytail",
      top: "tshirt",
      bottom: "trousers",
      accessory: "glasses",
    };
    const res = await fetch(`${base}/guestbook/admin/events/${context.event.id}/extras`, {
      method: "POST",
      headers: headers({ Cookie: `jwt_token=${token}; csrf_token=abc`, "X-CSRF-Token": "abc" }),
      body: JSON.stringify({ avatars: Array.from({ length: MAX_EXTRAS }, () => longest) }),
    });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { data: { extraCount: number } }).data.extraCount, MAX_EXTRAS);
    user.mock.restore();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  test("any signed-in account can create, but only with the CSRF header", async () => {
    const previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "guestbook-test-secret";
    const token = signToken({ id: externalIdOf(3), username: "new", system: "fndom", roles: [], lastLoggedInDt: 1 });
    const user = mock.method(mysqlDb, "findOne", async () => ({
      id: 3,
      external_id: externalIdOf(3),
      token,
      roles: "[]",
    }));
    const post = (extra: Record<string, string>) =>
      fetch(`${base}/guestbook/admin/events`, {
        method: "POST",
        headers: headers({ Cookie: `jwt_token=${token}; csrf_token=abc`, ...extra }),
        body: JSON.stringify(newBook({ title: "Mine", tableCount: 2, isCouple: false, coupleEmail: "c@example.com" })),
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
      req.user = { id: 77, externalId: "gbUser77", username: "u", system: "s", roles: [], lastLoggedInDt: null };
      next();
    });
    app.use(createGuestbookAdminController(context.db, context.relay), ErrorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`;
    const post = async (body: unknown) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const { data } = (await res.json()) as { data: { id?: number } };
      return { status: res.status, id: data.id };
    };
    // a form sent back to be corrected does not count
    for (let i = 0; i < 12; i++) assert.equal((await post({})).status, 400);
    const good = newBook({ title: "T", tableCount: 1, isCouple: false, coupleEmail: "c@example.com" });
    const admin = new GuestbookAdminService(context.db, context.relay);
    for (let i = 0; i < 10; i++) {
      const made = await post(good);
      assert.equal(made.status, 200);
      // one at a time, under the cap on guestbooks
      await admin.remove(77, made.id!);
    }
    assert.equal((await post(good)).status, 429);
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
    return { ws, next, closed, received };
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

  test("room view over sockets: the wall may send large frames, a phone may not", async () => {
    // a guestbook of its own: the shared one already has a screen on it
    const event = await new GuestbookAdminService(context.db, context.relay).create(
      OWNER,
      newBook({
        title: "Room",
        tableCount: 2,
        isOpen: true,
      }),
    );
    const { guestToken, guest } = await context.service.join(
      event.joinToken,
      validateJoinBody({ nickname: "Watcher", avatar: AVATAR, consentVersion: PRIVACY_POLICY_VERSION }),
    );
    const wall = await open(GUESTBOOK_WS_WALL_PATH, { type: "auth", key: event.wallKey, screen: "venue-1" });
    await wall.next("snapshot");
    const preview = await open(GUESTBOOK_WS_WALL_PATH, { type: "auth", key: event.wallKey, off: true });
    assert.deepEqual(await preview.next("report"), { type: "report", on: false, lead: false });
    preview.ws.terminate();
    const phone = await open(GUESTBOOK_WS_PHONE_PATH, { type: "auth", token: guestToken });
    await phone.next("ready");
    phone.ws.send(JSON.stringify({ type: "watch", on: true }));
    assert.deepEqual(await wall.next("report"), { type: "report", on: true, lead: true });
    wall.ws.send(JSON.stringify({ type: "hush" }));
    assert.deepEqual(await phone.next("hush"), { type: "hush" });
    wall.ws.send(JSON.stringify({ type: "played", cue: "farewell", ago: 0 }));
    assert.deepEqual(await phone.next("cue"), { type: "cue", cue: "farewell" });
    wall.ws.send("not json");
    wall.ws.send(JSON.stringify({ type: "scene", v: 1, p: "bad" }));
    wall.ws.send(
      JSON.stringify({
        type: "scene",
        v: 1,
        full: true,
        size: [1920, 1080],
        p: Array(500).fill([guest.id, 5000, 5000]),
        padding: "x".repeat(20_000),
      }),
    );
    const picture = await phone.next("room");
    assert.equal(picture.full, true);
    assert.deepEqual(picture.p, [[guest.id, 5000, 5000]]);
    assert.equal(wall.ws.readyState, WebSocket.OPEN);

    phone.ws.send(JSON.stringify({ type: "watch", on: true, padding: "x".repeat(1100) }));
    assert.equal(await phone.closed, 1009);
    wall.ws.send(JSON.stringify({ padding: "x".repeat(65 * 1024) }));
    assert.equal(await wall.closed, 1009);
  });

  test("what walls say they played is kept, once however many screens say it", async () => {
    const event = await new GuestbookAdminService(context.db, context.relay).create(
      OWNER,
      newBook({
        title: "Played",
        tableCount: 2,
      }),
    );
    const walls = await Promise.all(
      ["venue-2", "laptop-2"].map((screen) =>
        open(GUESTBOOK_WS_WALL_PATH, { type: "auth", key: event.wallKey, screen }),
      ),
    );
    for (const wall of walls) await wall.next("snapshot");
    walls[0].ws.send(JSON.stringify({ type: "played", cue: "nonsense" }));
    for (const wall of walls) wall.ws.send(JSON.stringify({ type: "played", cue: "rings" }));
    const kept = () => context.db.find<{ cue: string }>("tb_guestbook_moment", { event_id: event.id });
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    for (let i = 0; i < 100 && !(await kept()).length; i++) await wait(5);
    await wait(30);
    assert.deepEqual(
      (await kept()).map((r) => r.cue),
      ["rings"],
    );
    assert.equal(walls[0].ws.readyState, WebSocket.OPEN);
    for (const wall of walls) wall.ws.terminate();
  });

  test("every screen's reports are written down, also from one reloaded while a copy is open", async () => {
    const event = await new GuestbookAdminService(context.db, context.relay).create(
      31,
      newBook({
        title: "Reload",
        tableCount: 2,
        isCouple: false,
        coupleEmail: "c@example.com",
      }),
    );
    const screen = async (id: string) => {
      const wall = await open(GUESTBOOK_WS_WALL_PATH, { type: "auth", key: event.wallKey, screen: id });
      await wall.next("snapshot");
      return wall;
    };
    const say = (wall: Awaited<ReturnType<typeof screen>>, cue: string) =>
      wall.ws.send(JSON.stringify({ type: "played", cue, ago: 0 }));
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const kept = async () => {
      await wait(40);
      const rows = await context.db.find<{ cue: string }>("tb_guestbook_moment", { event_id: event.id });
      return rows.map((r) => r.cue);
    };
    const venue = await screen("venue-4");
    const copy = await screen("copy-4");
    say(venue, "march");
    assert.deepEqual(await kept(), ["march"]);

    // reloaded: a new page, so to the server a new screen, with a copy open all along
    venue.ws.terminate();
    await wait(40);
    const reloaded = await screen("venue-4b");
    say(reloaded, "toast");
    assert.deepEqual(await kept(), ["march", "toast"]);
    // and reloaded again while the server still holds the page before, its link dead
    const again = await screen("venue-4c");
    say(again, "cake");
    assert.deepEqual(await kept(), ["march", "toast", "cake"]);
    // what is played on the copy counts for the day too, and the same from two at once is one
    say(copy, "kiss");
    await wait(40);
    say(again, "kiss");
    assert.deepEqual(await kept(), ["march", "toast", "cake", "kiss"]);
    for (const wall of [reloaded, again, copy]) wall.ws.terminate();
  });

  test("each report is acknowledged once it is dealt with, and one sent again is not kept twice", async () => {
    const event = await new GuestbookAdminService(context.db, context.relay).create(
      32,
      newBook({
        title: "Acks",
        tableCount: 2,
        isCouple: false,
        coupleEmail: "c@example.com",
      }),
    );
    const screen = async (id: string) => {
      const wall = await open(GUESTBOOK_WS_WALL_PATH, { type: "auth", key: event.wallKey, screen: id });
      assert.equal((await wall.next("snapshot")).acks, true);
      return wall;
    };
    type Screen = Awaited<ReturnType<typeof screen>>;
    const say = (wall: Screen, id: number | undefined, more: object = {}) =>
      wall.ws.send(JSON.stringify({ type: "played", cue: "rings", id, ago: 0, ...more }));
    const acked = (wall: Screen) => wall.received.filter((m) => m.type === "ack").map((m) => m.id);
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const kept = async () => (await context.db.find("tb_guestbook_moment", { event_id: event.id })).length;

    const venue = await screen("venue-5");
    const copy = await screen("copy-5");
    say(venue, 1);
    // the same moment again is a report of its own
    say(venue, 2);
    // one without a number is from an earlier screen, which expects nothing back
    say(venue, undefined);
    await wait(60);
    // the same moment from another screen adds nothing, but is dealt with: it is not to be sent again
    say(copy, 1);
    await wait(60);
    assert.deepEqual([acked(venue), acked(copy), await kept()], [[1, 2], [1], 3]);

    venue.ws.terminate();
    await wait(40);
    const back = await screen("venue-5");
    // the acknowledgement never arrived, say: whenever it says it was
    say(back, 1, { ago: 60_000 });
    await wait(60);
    assert.deepEqual([acked(back), await kept()], [[1], 3]);
    back.ws.terminate();
    copy.ws.terminate();
  });

  test("a screen that floods its reports is cut short, and another screen's still count", async () => {
    const event = await new GuestbookAdminService(context.db, context.relay).create(
      OWNER,
      newBook({
        title: "Flood",
        tableCount: 2,
      }),
    );
    const recorded = mock.method(context.service, "recordPlayed");
    const screen = async (id: string) => {
      const wall = await open(GUESTBOOK_WS_WALL_PATH, { type: "auth", key: event.wallKey, screen: id });
      await wall.next("snapshot");
      return wall;
    };
    const flood = await screen("flood");
    for (let i = 0; i < 600; i++) flood.ws.send(JSON.stringify({ type: "played", cue: "toast" }));
    // closing is heard after all that was sent before it
    flood.ws.close();
    await flood.closed;
    const venue = await screen("venue-3");
    venue.ws.send(JSON.stringify({ type: "played", cue: "finale" }));
    const kept = () => context.db.find<{ cue: string }>("tb_guestbook_moment", { event_id: event.id });
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    for (let i = 0; i < 200 && !(await kept()).some((r) => r.cue === "finale"); i++) await wait(5);
    const cues = (await kept()).map((r) => r.cue);
    assert.equal(cues.filter((c) => c === "toast").length, PLAYED_BURST);
    assert.equal(cues.filter((c) => c === "finale").length, 1);
    // the rest were never read or queued
    assert.equal(recorded.mock.callCount(), PLAYED_BURST + 1);
    recorded.mock.restore();
    venue.ws.terminate();
  });

  test("a moment turned down for want of the couple is an ordinary answer: no error, no alert", async () => {
    const previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "guestbook-test-secret";
    const token = signToken({
      id: externalIdOf(OWNER),
      username: "host",
      system: "fndom",
      roles: [],
      lastLoggedInDt: 1,
    });
    const user = mock.method(mysqlDb, "findOne", async () => ({
      id: OWNER,
      external_id: externalIdOf(OWNER),
      token,
      roles: "[]",
    }));
    const event = await new GuestbookAdminService(context.db, context.relay).create(
      OWNER,
      newBook({
        title: "Stage",
        tableCount: 2,
      }),
    );
    const press = (cue: string) =>
      fetch(`${base}/guestbook/admin/events/${event.id}/cue`, {
        method: "POST",
        headers: headers({ Cookie: `jwt_token=${token}; csrf_token=abc`, "X-CSRF-Token": "abc" }),
        body: JSON.stringify({ cue }),
      });
    const wall = await open(GUESTBOOK_WS_WALL_PATH, { type: "auth", key: event.wallKey });
    await wall.next("snapshot");
    wall.ws.send(JSON.stringify({ type: "stage", stage: "away" }));

    let res = await press("toast");
    for (let i = 0; i < 50 && !((await res.clone().json()) as any).data.refused; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      res = await press("toast");
    }
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { data: object }).data, { screens: 0, refused: true });
    assert.deepEqual(((await (await press("march")).json()) as { data: object }).data, { screens: 1 });
    assert.deepEqual(await wall.next("cue"), { type: "cue", cue: "march" });

    wall.ws.terminate();
    user.mock.restore();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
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
