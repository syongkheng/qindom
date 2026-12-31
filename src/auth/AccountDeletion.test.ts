import { after, before, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import bcrypt from "bcrypt";
import knexFactory from "knex";
import tokenFilterDb from "../config/db/mysql.js";
import KnexSqlUtilities, { FindOptions } from "../utils/KnexSqlUtilities.js";
import { createKeyedLock } from "../utils/LockUtilities.js";
import { MailerUtilities } from "../utils/MailerUtilities.js";
import { PRIVACY_POLICY_VERSION } from "../constants/Privacy.js";
import { signToken } from "../token/Token.service.js";
import { RestRequestLogger } from "../middlewares/RestRequestLogger.js";
import { requestLogStore } from "../utils/logging/RequestLogStore.js";
import { CameraRelay } from "../camera/Camera.relay.js";
import { CameraService } from "../camera/Camera.service.js";
import { PairingCodeStore } from "../camera/Camera.pairing.js";
import { GuestbookRelay } from "../guestbook/Guestbook.relay.js";
import { validateUsernameBody } from "../profile/Profile.validator.js";
import createAuthController from "./Auth.controller.js";
import { AccountDeletionService, DELETED_PASSWORD } from "./AccountDeletion.service.js";
import { deletedPlaceholder, isReservedForDeleted } from "./AccountDeletion.placeholder.js";
import { validateRegisterBody } from "./Auth.validator.js";

// Account deletion: the real auth controller and MandatoryTokenFilter over an in-memory DB, and once over
// the real knex query builder (no connection) to check the statements themselves. Nothing leaves the machine.

type Row = Record<string, any>;

const USERS = "tb_aa_auth_user";
const KEYS = "tb_siri_api_key";
const TXNS = "tb_applepay_transaction";
const LABELS = "tb_applepay_card_label";
const CAMERAS = "tb_camera_device";
const LAYOUTS = "tb_house_layout";
const SHARES = "tb_house_share";
const EVENTS = "tb_guestbook_event";
const GUESTS = "tb_guestbook_guest";
const MESSAGES = "tb_guestbook_message";
const ANALYTICS = "tb_analytics_event";
const BUS_STOPS = "tb_lta_bus_stop";
const BUS_ROUTES = "tb_lta_bus_route";
const MRT = "tb_lta_mrt_station";

const PASSWORD = "Str0ng!pass";
const SYSTEM = "fnd";
/** Columns whose collation ignores case and accents, as the database's does. */
const FOLDED = new Set(["username", "email", "couple_email", "created_by", "user_id", "username_system"]);
const fold = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const equals = (column: string, a: unknown, b: unknown) =>
  FOLDED.has(column) && typeof a === "string" && typeof b === "string" ? fold(a) === fold(b) : a === b;

/** The query-builder calls the services make in `extraWhere`, collected as row predicates. */
function predicates(extraWhere?: FindOptions["extraWhere"]) {
  const tests: ((row: Row) => boolean)[] = [];
  const query = {
    whereRaw(sql: string, [value]: unknown[]) {
      const column = /^CAST\((\w+) AS BINARY\) = \?$/.exec(sql)![1];
      tests.push((row) => row[column] === value);
      return query;
    },
    where(column: string, operator: string, value: number) {
      assert.equal(operator, ">=");
      tests.push((row) => row[column] >= value);
      return query;
    },
    whereNull(column: string) {
      tests.push((row) => row[column] == null);
      return query;
    },
    whereIn(column: string, values: unknown[]) {
      tests.push((row) => values.includes(row[column]));
      return query;
    },
  };
  extraWhere?.(query as never);
  return (row: Row) => tests.every((t) => t(row));
}

function fakeDb() {
  const tables: Record<string, Row[]> = {};
  const lock = createKeyedLock();
  /** `updateMany` on this table throws. */
  const fail: { table?: string } = {};
  const table = (name: string) => (tables[name] ??= []);
  const matches = (row: Row, where: Row) => Object.entries(where).every(([k, v]) => equals(k, row[k], v));
  const project = (row: Row, columns?: readonly string[]) =>
    !columns || columns.includes("*") ? { ...row } : Object.fromEntries(columns.map((c) => [c, row[c]]));
  let nextId = 1;
  const select = (name: string, where: Row, extraWhere?: FindOptions["extraWhere"]) => {
    const extra = predicates(extraWhere);
    return table(name).filter((row) => matches(row, where) && extra(row));
  };
  const db = {
    async find(name: string, where: Row = {}, options: FindOptions = {}) {
      const rows = select(name, where, options.extraWhere).map((r) => project(r, options.columns));
      return options.limit ? rows.slice(0, options.limit) : rows;
    },
    async findOne(name: string, where: Row = {}, columns: readonly string[] = ["*"]) {
      const row = select(name, where)[0];
      return row ? project(row, columns) : undefined;
    },
    async findOneForUpdate(name: string, where: Row, columns: readonly string[]) {
      return db.findOne(name, where, columns);
    },
    async update(name: string, where: Row, data: Row) {
      const rows = select(name, where);
      rows.forEach((r) => Object.assign(r, data));
      return rows;
    },
    async updateMany(name: string, where: Row, data: Row, extraWhere?: FindOptions["extraWhere"]) {
      if (fail.table === name) throw new Error(`Update many failed: ${name}`);
      const rows = select(name, where, extraWhere);
      rows.forEach((r) => Object.assign(r, data));
      return rows.length;
    },
    async insert(name: string, data: Row) {
      const row = { id: nextId++, ...data };
      table(name).push(row);
      return row;
    },
    /** One at a time (the row lock), and a throw puts every row back as it was. */
    transaction<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
      return lock("tx", async () => {
        const snapshot = new Map(Object.values(tables).flatMap((rows) => rows.map((r) => [r, { ...r }] as const)));
        try {
          return await work(db);
        } catch (error) {
          for (const [row, before] of snapshot) {
            for (const column of Object.keys(row)) if (!(column in before)) delete row[column];
            Object.assign(row, before);
          }
          throw error;
        }
      });
    },
  };
  return { db, tables, table, fail };
}

let store = fakeDb();
const relay = new CameraRelay();
const pairing = new PairingCodeStore();
let guestbooks = new GuestbookRelay();
const closedRooms: number[] = [];
let failCleanup = false;
/** The fake of the moment, behind one object the controller can keep. */
const db = new Proxy({} as ReturnType<typeof fakeDb>["db"], {
  get: (_target, key) => store.db[key as keyof typeof store.db],
});

const rows = (name: string) => store.table(name);
const user = (id: number) => rows(USERS).find((u) => u.id === id)!;

let seeded = 0;
async function seedUser(over: Row = {}): Promise<Row> {
  seeded++;
  const username = over.username ?? `person${seeded}`;
  const system = over.system ?? SYSTEM;
  return store.db.insert(USERS, {
    external_id: `seed${String(seeded).padStart(4, "0")}`,
    username,
    email: `${username}@example.com`,
    email_verified: 1,
    verify_code: "hash",
    verify_code_expires_at: 5,
    verify_attempts: 2,
    password: await bcrypt.hash(PASSWORD, 4),
    system,
    country: "SG",
    roles: JSON.stringify(["TRAVEL_R3"]),
    username_system: `${username}_${system}`,
    state: "ACTIVE",
    consent_dt: 100,
    consent_version: PRIVACY_POLICY_VERSION,
    last_logged_in_dt: 200,
    token: null,
    pfp_picture_blob: "data:image/png;base64,AAAA",
    created_dt: 1000,
    created_by: "SYSTEM",
    record_status: "A",
    ...over,
  });
}

/** One of everything an account can own. */
async function seedData(owner: Row, couple = owner.email as string) {
  const add = (name: string, row: Row) => store.db.insert(name, row);
  const mine = { created_by_id: owner.id };
  const ids = {
    key: await add(KEYS, { user_id: owner.id, name: "My iPhone", key_hint: "abcde", record_status: "A" }),
    txn: await add(TXNS, {
      ...mine,
      amount: "12.30",
      currency: "SGD",
      merchant: "Corner Cafe",
      name: "DBS card",
      category: "food",
      card_last4: "1234",
      occurred_dt: 7,
      record_status: "A",
    }),
    label: await add(LABELS, { ...mine, card_last4: "1234", label: "Joint card" }),
    camera: await add(CAMERAS, {
      user_id: owner.id,
      uuid: "cam-1",
      name: "Kitchen",
      last_seen_dt: 9,
      record_status: "A",
    }),
    layout: await add(LAYOUTS, { ...mine, name: "Our flat", data: '{"plan":1}', record_status: "A" }),
    share: await add(SHARES, { ...mine, name: "Our flat", data: '{"plan":1}', token: "share-1", record_status: "A" }),
    event: await add(EVENTS, {
      user_id: owner.id,
      title: "Alex and Sam",
      couple_email: couple,
      wishes: '["Congrats"]',
      record_status: "A",
    }),
  };
  return ids;
}

let server: Server;
let base: string;
let ip = 0;
const previousSecret = process.env.JWT_SECRET;
const logged: string[] = [];

before(async () => {
  process.env.JWT_SECRET = "test-secret";
  mock.method(MailerUtilities, "sendMail", async () => {});
  mock.method(tokenFilterDb, "findOne", (name: string, where: Row, columns?: readonly string[]) =>
    store.db.findOne(name, where, columns),
  );
  mock.method(requestLogStore, "append", async (entry: unknown) => void logged.push(JSON.stringify(entry)));
  for (const method of ["log", "error", "warn"] as const) {
    mock.method(console, method, (...args: unknown[]) => void logged.push(args.join(" ")));
  }

  const camera = new CameraService(db as never, relay, pairing);
  const app = express();
  app.use(RestRequestLogger);
  app.use(express.json());
  app.use(cookieParser());
  app.use(
    "/auth",
    createAuthController(db as never, undefined, {
      camera,
      guestbooks: {
        closeRoom(eventId) {
          if (failCleanup) throw new Error("socket gone");
          closedRooms.push(eventId);
          guestbooks.closeRoom(eventId);
        },
      },
    }),
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth`;
});

after(async () => {
  mock.restoreAll();
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  store = fakeDb();
  guestbooks = new GuestbookRelay();
  closedRooms.length = 0;
  logged.length = 0;
  failCleanup = false;
});

function sessionFor(row: Row): string {
  const token = signToken({
    id: row.external_id,
    username: row.username,
    system: row.system,
    roles: [],
    lastLoggedInDt: 0,
  });
  row.token = token;
  return token;
}

async function post(path: string, body: unknown, token?: string, csrf = true) {
  const headers: Record<string, string> = { "X-Real-IP": `10.1.0.${ip++ % 250}`, "Content-Type": "application/json" };
  if (token) {
    headers.Cookie = `jwt_token=${token}; csrf_token=csrf123`;
    if (csrf) headers["X-CSRF-Token"] = "csrf123";
  }
  const res = await fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as any, cookies: res.headers.getSetCookie() };
}
const deleteAccount = (token?: string, password = PASSWORD) => post("/account/delete", { password }, token);

/** Every table as text, to show nothing changed. */
const everything = () => JSON.stringify(Object.entries(store.tables).filter(([, list]) => list.length));

describe("POST /auth/account/delete: refusals", () => {
  test("no session → 401, no CSRF → 403, no password → 400; nothing changes", async () => {
    const owner = await seedUser();
    await seedData(owner);
    const token = sessionFor(owner);
    const before = everything();
    assert.equal((await deleteAccount()).status, 401);
    assert.equal((await post("/account/delete", { password: PASSWORD }, token, false)).status, 403);
    const blank = await post("/account/delete", {}, token);
    assert.equal(blank.status, 400);
    assert.equal(blank.json.data.code, "invalid_request_password");
    assert.equal(everything(), before);
  });

  test("a wrong password → 401 invalid_login_credentials; nothing changes and the session stays", async () => {
    const owner = await seedUser();
    await seedData(owner);
    const token = sessionFor(owner);
    const before = everything();
    const res = await deleteAccount(token, "Wr0ng!pass");
    assert.equal(res.status, 401);
    assert.equal(res.json.data.code, "invalid_login_credentials");
    assert.notEqual(res.json.status, "token_invalid"); // fndom must not read it as a dead session
    assert.deepEqual(res.cookies, []);
    assert.equal(everything(), before);
  });

  test("shares the 10-failures-per-user limit of the password checks", async () => {
    const owner = await seedUser({ id: 4242 });
    const token = sessionFor(owner);
    for (let i = 0; i < 10; i++) assert.equal((await deleteAccount(token, "Wr0ng!pass")).status, 401);
    assert.equal((await deleteAccount(token)).status, 429);
    assert.equal(user(4242).record_status, "A");
  });

  test("an owner (by the DB row, whatever the JWT says) → 403", async () => {
    const owner = await seedUser({ roles: JSON.stringify(["SYSTEM_R5"]) });
    await seedData(owner);
    const token = sessionFor(owner);
    const before = everything();
    const res = await deleteAccount(token);
    assert.equal(res.status, 403);
    assert.equal(res.json.data.code, "forbidden_access");
    assert.equal(everything(), before);
  });
});

describe("POST /auth/account/delete: success", () => {
  test("the user row is anonymised, keeps its external id and consent, and the session ends", async () => {
    const owner = await seedUser();
    const token = sessionFor(owner);
    const started = Date.now();
    const res = await deleteAccount(token);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.data, { deleted: true });
    for (const name of ["jwt_token", "csrf_token"]) {
      assert.ok(
        res.cookies.some((c) => c.startsWith(`${name}=;`) && c.includes("01 Jan 1970")),
        name,
      );
    }

    const row = user(owner.id);
    const placeholder = row.username as string;
    assert.match(placeholder, new RegExp(`^!deleted_\\d{13}_${row.external_id}$`));
    assert.ok(Number(placeholder.split("_")[1]) >= started);
    assert.equal(row.email, placeholder);
    assert.equal(row.username_system, `${placeholder}_fnd`);
    assert.equal(row.password, DELETED_PASSWORD);
    assert.equal(await bcrypt.compare(DELETED_PASSWORD, row.password), false);
    for (const column of [
      "verify_code",
      "verify_code_expires_at",
      "token",
      "country",
      "pfp_picture_blob",
      "last_logged_in_dt",
    ]) {
      assert.equal(row[column], null, column);
    }
    assert.equal(row.verify_attempts, 0);
    assert.equal(row.roles, "[]");
    assert.equal(row.record_status, "D");
    assert.equal(row.external_id, owner.external_id);
    assert.deepEqual(
      [row.created_dt, row.system, row.state, row.consent_dt, row.consent_version, row.created_by],
      [1000, "fnd", "ACTIVE", 100, PRIVACY_POLICY_VERSION, "SYSTEM"],
    );
    assert.equal((await post("/verification", {}, token)).status, 401);
  });

  test("a row without an external id is given one", async () => {
    const owner = await seedUser({ external_id: null });
    await new AccountDeletionService(
      db as never,
      {},
      { generateId: () => "Gener8ed", now: () => 1_700_000_000_000 },
    ).delete(owner.id, { password: PASSWORD });
    assert.equal(user(owner.id).external_id, "Gener8ed");
    assert.equal(user(owner.id).username, "!deleted_1700000000000_Gener8ed");
  });

  test("everything the account owns is anonymised, and nobody else's", async () => {
    const owner = await seedUser();
    const other = await seedUser();
    const mine = await seedData(owner);
    const theirs = await seedData(other);
    const theirsBefore = JSON.stringify([theirs, user(other.id)]);
    assert.equal((await deleteAccount(sessionFor(owner))).status, 200);
    const p = user(owner.id).username;

    assert.deepEqual([mine.key.name, mine.key.key_hint, mine.key.record_status], [p, null, "D"]);
    assert.deepEqual(
      [mine.txn.merchant, mine.txn.name, mine.txn.category, mine.txn.card_last4, mine.txn.record_status],
      [p, p, p, null, "D"],
    );
    assert.deepEqual([mine.txn.amount, mine.txn.currency, mine.txn.occurred_dt], ["12.30", "SGD", 7]);
    assert.deepEqual([mine.label.label, mine.label.card_last4], [p, "1234"]);
    assert.deepEqual([mine.camera.name, mine.camera.record_status, mine.camera.last_seen_dt], [p, "D", null]);
    for (const row of [mine.layout, mine.share]) {
      assert.deepEqual([row.name, row.data, row.record_status], [p, "{}", "D"]);
    }
    assert.deepEqual(
      [mine.event.title, mine.event.couple_email, mine.event.wishes, mine.event.record_status],
      [p, p, null, "D"],
    );
    assert.deepEqual(closedRooms, [mine.event.id]);
    assert.equal(JSON.stringify([theirs, user(other.id)]), theirsBefore);
  });

  test("a lapsed sign-up under a mistyped email is found by its username, exactly", async () => {
    const owner = await seedUser({ username: "typo" });
    const lapsed = { username: "typo", email_verified: 0, record_status: "D" };
    const mistyped = await seedUser({ ...lapsed, email: "tpyo@example.com" });
    // matches both ways: written once
    const both = await seedUser({ ...lapsed, email: "typo@example.com", external_id: null });
    const otherCase = await seedUser({ ...lapsed, username: "Typo", email: "other@example.com" });
    const accented = await seedUser({ ...lapsed, username: "typó", email: "accent@example.com" });
    const elsewhere = await seedUser({ ...lapsed, system: "xyz", email: "else@example.com" });
    const former = await seedUser({ ...lapsed, email_verified: 1, email: "former@example.com" });
    const kept = JSON.stringify([otherCase, accented, elsewhere, former]);
    let made = 0;
    await new AccountDeletionService(db as never, {}, { generateId: () => `Made000${++made}` }).delete(owner.id, {
      password: PASSWORD,
    });

    const now = user(owner.id).username.split("_")[1];
    for (const row of [mistyped, both]) {
      const placeholder = `!deleted_${now}_${user(row.id).external_id}`;
      assert.deepEqual(
        [user(row.id).username, user(row.id).email, user(row.id).username_system, user(row.id).password],
        [placeholder, placeholder, `${placeholder}_fnd`, DELETED_PASSWORD],
      );
    }
    assert.equal(made, 1);
    assert.equal(JSON.stringify([otherCase, accented, elsewhere, former]), kept);
  });

  test("lapsed sign-ups with the same email are anonymised too, each under its own external id", async () => {
    const owner = await seedUser({ username: "lapsed" });
    const stale = await seedUser({ username: "older", email: "lapsed@example.com", record_status: "D" });
    const noId = await seedUser({
      username: "oldest",
      email: "lapsed@example.com",
      record_status: "D",
      external_id: null,
    });
    const accented = await seedUser({ username: "accent", email: "lápsed@example.com", record_status: "D" });
    const elsewhere = await seedUser({
      username: "else",
      email: "lapsed@example.com",
      system: "xyz",
      record_status: "D",
    });
    await deleteAccount(sessionFor(owner));

    const now = user(owner.id).username.split("_")[1];
    assert.equal(user(stale.id).email, `!deleted_${now}_${user(stale.id).external_id}`);
    assert.equal(user(stale.id).username, user(stale.id).email);
    assert.equal(user(stale.id).password, DELETED_PASSWORD);
    assert.match(user(noId.id).external_id, /^[A-Za-z0-9]{8}$/);
    assert.equal(user(noId.id).email, `!deleted_${now}_${user(noId.id).external_id}`);
    assert.equal(user(accented.id).email, "lápsed@example.com");
    assert.equal(user(elsewhere.id).email, "lapsed@example.com");
  });
});

describe("guestbooks", () => {
  const event = (row: Row) => store.db.insert(EVENTS, { title: "Title", wishes: '["Hi"]', record_status: "A", ...row });

  test("by role: creator and couple, creator only, couple only; guests are never touched", async () => {
    const owner = await seedUser({ username: "wed" });
    const email = "wed@example.com";
    const both = await event({ user_id: owner.id, couple_email: email });
    const bothDeleted = await event({ user_id: owner.id, couple_email: email, record_status: "D" });
    const forOthers = await event({ user_id: owner.id, couple_email: "friends@example.com" });
    const coupleOnly = await event({ user_id: 999, couple_email: email });
    const coupleOnlyDeleted = await event({ user_id: 999, couple_email: email, record_status: "D" });
    const lookalike = await event({ user_id: 999, couple_email: "wéd@example.com" });
    const guest = await store.db.insert(GUESTS, { event_id: both.id, nickname: "Aunt May", record_status: "A" });
    const message = await store.db.insert(MESSAGES, { event_id: both.id, public_text: "Yay", record_status: "A" });
    const untouched = JSON.stringify([forOthers, lookalike, guest, message]);
    await deleteAccount(sessionFor(owner));
    const p = user(owner.id).username;

    for (const row of [both, bothDeleted]) {
      assert.deepEqual([row.title, row.couple_email, row.wishes, row.record_status], [p, p, null, "D"]);
    }
    assert.deepEqual(
      [coupleOnly.title, coupleOnly.couple_email, coupleOnly.wishes, coupleOnly.record_status],
      ["Title", p, '["Hi"]', "A"],
    );
    assert.deepEqual([coupleOnlyDeleted.couple_email, coupleOnlyDeleted.record_status], [p, "D"]);
    assert.equal(JSON.stringify([forOthers, lookalike, guest, message]), untouched);
    assert.deepEqual(closedRooms, [both.id, bothDeleted.id]);
  });

  test("an email another active account has verified is not rewritten", async () => {
    const owner = await seedUser({ username: "two" });
    await seedUser({ username: "two-other", email: "two@example.com", system: "xyz" });
    const both = await event({ user_id: owner.id, couple_email: "two@example.com" });
    const coupleOnly = await event({ user_id: 999, couple_email: "two@example.com" });
    const before = JSON.stringify(coupleOnly);
    await deleteAccount(sessionFor(owner));
    assert.deepEqual([both.record_status, both.couple_email], ["D", "two@example.com"]);
    assert.equal(both.title, user(owner.id).username);
    assert.equal(JSON.stringify(coupleOnly), before);
  });

  test("an account with no verified email is nobody's couple", async () => {
    const owner = await seedUser({ username: "unver", email_verified: 0 });
    const made = await event({ user_id: owner.id, couple_email: "unver@example.com" });
    const before = JSON.stringify(made);
    await new AccountDeletionService(db as never).delete(owner.id, { password: PASSWORD });
    assert.equal(JSON.stringify(made), before);
  });
});

describe("analytics events", () => {
  const event = (row: Row) =>
    store.db.insert(ANALYTICS, {
      session_id: "s1",
      user_id: null,
      ip_address: "1.2.3.4",
      user_agent: "Browser",
      created_at: 5000,
      ...row,
    });
  const identity = (row: Row) => [row.user_id, row.ip_address, row.user_agent];

  test("theirs lose IP and user agent, leftover usernames become the external id, same sessions too", async () => {
    const owner = await seedUser({ username: "Ana", external_id: "AnaExt01" });
    const own = await event({ user_id: "AnaExt01" });
    const sameSession = await event({});
    const leftover = await event({ user_id: "Ana", session_id: "s2" });
    const leftoverSession = await event({ session_id: "s2" });
    const tooOld = await event({ user_id: "Ana", session_id: "s3", created_at: 999 });
    const otherName = await event({ user_id: "ana", session_id: "s4" });
    const otherUser = await event({ user_id: "BobExt01" });
    const otherCaseId = await event({ user_id: "anaext01", session_id: "s5" });
    const stranger = await event({ session_id: "s6" });
    await deleteAccount(sessionFor(owner));

    assert.deepEqual(identity(own), ["AnaExt01", null, null]);
    assert.deepEqual(identity(sameSession), [null, null, null]);
    assert.deepEqual(identity(leftover), ["AnaExt01", null, null]);
    assert.deepEqual(identity(leftoverSession), [null, null, null]);
    assert.deepEqual(identity(tooOld), ["Ana", "1.2.3.4", "Browser"]);
    assert.deepEqual(identity(otherName), ["ana", "1.2.3.4", "Browser"]);
    assert.deepEqual(identity(otherUser), ["BobExt01", "1.2.3.4", "Browser"]);
    assert.deepEqual(identity(otherCaseId), ["anaext01", "1.2.3.4", "Browser"]);
    assert.deepEqual(identity(stranger), [null, "1.2.3.4", "Browser"]);
  });

  test("another system's account never claims a username's events", async () => {
    const owner = await seedUser({ username: "Ben", system: "xyz" });
    const leftover = await event({ user_id: "Ben" });
    await deleteAccount(sessionFor(owner));
    assert.deepEqual(identity(leftover), ["Ben", "1.2.3.4", "Browser"]);
  });
});

describe("created_by names", () => {
  test("LTA tables the user loaded nothing into are not written", async () => {
    const owner = await seedUser({ username: "Nobody" });
    await store.db.insert(BUS_STOPS, { created_by: "SYSTEM" });
    store.fail.table = BUS_STOPS;
    assert.equal((await deleteAccount(sessionFor(owner))).status, 200);
  });

  const seedLta = async (name: string) =>
    Promise.all([BUS_STOPS, BUS_ROUTES, MRT].map((t) => store.db.insert(t, { created_by: name })));
  const authors = (list: Row[]) => list.map((row) => row.created_by);

  test("exactly the username is replaced, in the three LTA tables and on user rows", async () => {
    const owner = await seedUser({ username: "Loader" });
    const made = await seedUser({ created_by: "Loader" });
    const mine = await seedLta("Loader");
    const others = await seedLta("loader");
    await deleteAccount(sessionFor(owner));
    const p = user(owner.id).username;
    assert.deepEqual(authors(mine), [p, p, p]);
    assert.equal(user(made.id).created_by, p);
    assert.deepEqual(authors(others), ["loader", "loader", "loader"]);
  });

  test("an account called SYSTEM, or a name another system's account has, leaves them", async () => {
    const system = await seedUser({ username: "System" });
    const shared = await seedUser({ username: "Twin" });
    await seedUser({ username: "twin", system: "xyz", email: "twin-x@example.com" });
    const rowsBefore = [...(await seedLta("System")), ...(await seedLta("Twin"))];
    await deleteAccount(sessionFor(system));
    await deleteAccount(sessionFor(shared));
    assert.deepEqual(authors(rowsBefore), ["System", "System", "System", "Twin", "Twin", "Twin"]);
    assert.equal(user(system.id).record_status, "D");
    assert.equal(user(shared.id).record_status, "D");
  });
});

describe("all or nothing", () => {
  for (const table of [KEYS, EVENTS, ANALYTICS, BUS_STOPS, USERS]) {
    test(`a failure writing ${table} changes nothing and keeps the session`, async () => {
      const owner = await seedUser({ username: "keep" });
      await seedData(owner);
      await store.db.insert(ANALYTICS, { user_id: owner.external_id, session_id: "s", ip_address: "1.1.1.1" });
      await store.db.insert(BUS_STOPS, { created_by: "keep" });
      const token = sessionFor(owner);
      const before = everything();
      store.fail.table = table;
      const res = await deleteAccount(token);
      assert.equal(res.status, 500);
      assert.equal(everything(), before);
      assert.deepEqual(res.cookies, []);
      assert.deepEqual(closedRooms, []);
      assert.equal((await post("/verification", {}, token)).status, 200);
    });
  }

  test("a double submit deletes once: the second finds nothing to do", async () => {
    const owner = await seedUser();
    await seedData(owner);
    let time = 1_700_000_000_000;
    const service = new AccountDeletionService(db as never, {}, { now: () => time++ });
    await Promise.all([1, 2].map(() => service.delete(owner.id, { password: PASSWORD })));
    assert.equal(user(owner.id).username.split("_")[1], "1700000000000");
  });

  test("cleanup that fails after the commit doesn't fail the deletion", async () => {
    const owner = await seedUser();
    await seedData(owner);
    failCleanup = true;
    const res = await deleteAccount(sessionFor(owner));
    assert.equal(res.status, 200);
    assert.equal(user(owner.id).record_status, "D");
    assert.ok(logged.some((line) => line.includes(`Cleanup for user ${owner.external_id} failed`)));
  });
});

describe("live connections", () => {
  const socket = () => {
    const closed: number[] = [];
    return { closed, bufferedAmount: 0, send() {}, close: (code?: number) => void closed.push(code!) };
  };

  test("the user's phones and open dashboards are closed, nobody else's", async () => {
    const owner = await seedUser();
    const [phone, dashboard, otherPhone, otherDashboard] = [socket(), socket(), socket(), socket()];
    relay.addPhone(phone, { deviceId: "mine", userId: owner.id, name: "Kitchen" });
    relay.addDashboard(dashboard, owner.id);
    relay.addPhone(otherPhone, { deviceId: "other", userId: 888, name: "Hall" });
    relay.addDashboard(otherDashboard, 888);
    await deleteAccount(sessionFor(owner));
    assert.deepEqual([phone.closed, dashboard.closed], [[4401], [4401]]);
    assert.deepEqual([otherPhone.closed, otherDashboard.closed], [[], []]);
    assert.equal(relay.isOnline("mine"), false);
    assert.equal(relay.isOnline("other"), true);
  });
});

describe("afterwards", () => {
  test("the same email and username register again and inherit nothing", async () => {
    const owner = await seedUser({ username: "again" });
    await seedData(owner);
    await store.db.insert(ANALYTICS, { user_id: owner.external_id, session_id: "s", ip_address: "1.1.1.1" });
    const oldToken = sessionFor(owner);
    await deleteAccount(oldToken);

    const reg = await post("/register", {
      username: "again",
      email: "again@example.com",
      password: PASSWORD,
      system: SYSTEM,
      consentVersion: PRIVACY_POLICY_VERSION,
    });
    assert.equal(reg.status, 200, JSON.stringify(reg.json));
    const fresh = rows(USERS).find((u) => u.email === "again@example.com")!;
    assert.notEqual(fresh.id, owner.id);
    assert.notEqual(fresh.external_id, owner.external_id);
    for (const [name, column] of [
      [KEYS, "user_id"],
      [TXNS, "created_by_id"],
      [LABELS, "created_by_id"],
      [CAMERAS, "user_id"],
      [LAYOUTS, "created_by_id"],
      [SHARES, "created_by_id"],
      [EVENTS, "user_id"],
    ]) {
      assert.equal(rows(name).filter((r) => r[column] === fresh.id).length, 0, name);
    }
    assert.equal(rows(EVENTS).filter((r) => r.couple_email === "again@example.com").length, 0);
    assert.equal(rows(ANALYTICS).filter((r) => r.user_id === fresh.external_id).length, 0);

    // the deleted account's old cookie can't sign the new one out
    fresh.token = "current-session";
    assert.equal((await post("/logout", {}, oldToken, false)).status, 200);
    assert.equal(fresh.token, "current-session");
    assert.equal((await post("/verification", {}, oldToken)).status, 401);
  });

  test("an old cookie of a live account doesn't revoke its later session either", async () => {
    const owner = await seedUser({ username: "relog" });
    const old = sessionFor(owner);
    owner.token = "a-newer-session";
    await post("/logout", {}, old, false);
    assert.equal(owner.token, "a-newer-session");
  });

  test("no log line or stored request carries the password, username or email", async () => {
    const owner = await seedUser({ username: "Quietone" });
    await seedData(owner);
    const token = sessionFor(owner);
    await deleteAccount(token, "Wr0ng!pass");
    store.fail.table = TXNS;
    await deleteAccount(token);
    store.fail.table = undefined;
    failCleanup = true;
    await deleteAccount(token);
    const all = logged.join("\n");
    assert.equal(logged.filter((line) => line.includes("/auth/account/delete")).length >= 6, true, all);
    assert.doesNotMatch(all, /quietone|Str0ng!pass|Wr0ng!pass/i);
    assert.ok(all.includes(owner.external_id));
  });
});

describe("the placeholder", () => {
  const placeholder = deletedPlaceholder(Date.now(), "Abcd1234");

  test("is 31 characters and fits every column it is written to", () => {
    assert.equal(placeholder.length, 31);
    // widths from the migrations
    const widths = {
      "user.username": 64,
      "user.email": 255,
      "user.created_by": 64,
      "siri_api_key.name": 100,
      "applepay_transaction.merchant": 255,
      "applepay_transaction.name": 255,
      "applepay_transaction.category": 64,
      "applepay_card_label.label": 64,
      "camera_device.name": 60,
      "house_layout.name": 100,
      "house_share.name": 100,
      "guestbook_event.title": 100,
      "guestbook_event.couple_email": 255,
      "lta.created_by": 64,
    };
    for (const [column, width] of Object.entries(widths)) assert.ok(placeholder.length <= width, column);
    // username_system VARCHAR(512) with a system of up to 256
    assert.ok(`${placeholder}_${"s".repeat(256)}`.length <= 512);
  });

  test("its prefix can't be signed up or renamed to, in any look-alike", () => {
    const lookalikes = [
      "!deleted",
      placeholder,
      "!DeLeTeD_me",
      "!délèted",
      "！ｄｅｌｅｔｅｄ",
      "!de\u200Bleted",
      "\u00AD!deleted",
      "!dele\u0301ted",
    ];
    const reg = { email: "a@example.com", password: PASSWORD, system: SYSTEM, consentVersion: PRIVACY_POLICY_VERSION };
    for (const name of lookalikes) {
      assert.ok(isReservedForDeleted(name), JSON.stringify(name));
      assert.throws(() => validateRegisterBody({ ...reg, username: name }), { code: "invalid_request_username" });
      assert.throws(() => validateUsernameBody({ newUsername: name }), { code: "invalid_request_newUsername" });
    }
    assert.throws(() => validateRegisterBody({ ...reg, username: "fine", email: "!Deleted@example.com" }), {
      code: "invalid_request_email",
    });
    for (const name of ["deleted", "not!deleted", "!delete", "Didi"])
      assert.equal(isReservedForDeleted(name), false, name);
  });
});

describe("the statements, through the real query builder", () => {
  test("one transaction: the user row is locked first and written last, every write is filtered", async () => {
    const password = await bcrypt.hash(PASSWORD, 4);
    const statements: { sql: string; bindings: unknown[] }[] = [];
    const account = {
      id: 7,
      external_id: "Real0001",
      username: "Real",
      email: "real@example.com",
      email_verified: 1,
      password,
      system: SYSTEM,
      roles: "[]",
      created_dt: 1000,
      username_system: "Real_fnd",
    };
    const answer = (sql: string): unknown[] => {
      if (sql.includes("for update")) return [account];
      if (sql.startsWith("select `id`, `session_id`")) return [{ id: 11, session_id: "s1" }];
      if (sql.startsWith("select `id`, `created_by`")) return [{ id: 8, created_by: "Real" }];
      if (sql.startsWith("select `created_by`")) return [{ created_by: "Real" }];
      if (sql.includes("from `tb_guestbook_event`")) return [{ id: 3, user_id: 7, couple_email: "real@example.com" }];
      return [];
    };
    // the driver's side of a connection: record the statement, answer it
    const connection = {
      __knexUid: "fake",
      query({ sql }: { sql: string }, bindings: unknown[], done: (e: null, rows: unknown, f: unknown[]) => void) {
        statements.push({ sql, bindings: bindings ?? [] });
        done(null, sql.startsWith("update") ? { affectedRows: 1 } : answer(sql), []);
      },
    };
    const knex = knexFactory({ client: "mysql2" });
    knex.client.acquireConnection = async () => connection;
    knex.client.releaseConnection = async () => {};
    try {
      await new AccountDeletionService(new KnexSqlUtilities(knex)).delete(7, { password: PASSWORD });
    } finally {
      await knex.destroy();
    }

    const sql = statements.map((s) => s.sql);
    assert.equal(sql[0], "BEGIN;");
    assert.equal(sql.at(-1), "COMMIT;");
    assert.match(sql[1], /^select .* from `tb_aa_auth_user` where .* limit \? for update$/);
    assert.match(sql.at(-2)!, /^update `tb_aa_auth_user` set `username` = \?, `email` = \?, `username_system` = \?/);
    const updates = sql.filter((s) => s.startsWith("update"));
    for (const update of updates) assert.match(update, / where /);
    assert.deepEqual(
      [...new Set(updates.map((u) => u.split("`")[1]))].sort(),
      [ANALYTICS, LABELS, TXNS, CAMERAS, EVENTS, LAYOUTS, SHARES, BUS_ROUTES, BUS_STOPS, MRT, KEYS, USERS].sort(),
    );
    assert.ok(updates.some((u) => u.includes("`user_id` is null and `session_id` in (?)")));
    // nothing filtered on an unindexed column alone: those would lock their whole table
    assert.ok(updates.every((u) => !u.includes("where `user_id` = ?") || !u.includes("tb_analytics_event")));
    assert.ok(updates.includes("update `tb_aa_auth_user` set `created_by` = ? where `id` = ?"));
  });
});
