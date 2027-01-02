import { test, after } from "node:test";
import assert from "node:assert/strict";
import { AddressInfo } from "node:net";
import express, { RequestHandler } from "express";
import cookieParser from "cookie-parser";
import { clearAlertChatCache, TgBotService, toTgAdminDto } from "./TgBot.service.js";
import createTgBotController from "./TgBot.controller.js";
import { validateAdminAlertsBody, validateAdminBody } from "./TgBot.validator.js";
import { BaseException } from "../exceptions/AppExceptions.js";
import { Roles } from "../auth/Permission.js";
import { signStepUpToken } from "../auth/AdminStepUp.js";

type Row = Record<string, any>;

/** In-memory stand-in for the KnexSqlUtilities calls TgBotService makes (no raw SQL). */
function fakeDb(rows: Row[] = []) {
  const matches = (row: Row, where: Row) => Object.entries(where).every(([k, v]) => row[k] === v);
  const db = {
    async find(
      _t: string,
      where: Row,
      opts: {
        limit?: number;
        orderBy?: string;
        orderDirection?: string;
        columns?: readonly string[];
        extraWhere?: (qb: unknown) => void;
      } = {},
    ) {
      const notNull: string[] = [];
      const inLists: [string, unknown[]][] = [];
      opts.extraWhere?.({
        whereNotNull: (col: string) => notNull.push(col),
        whereIn: (col: string, values: unknown[]) => inLists.push([col, values]),
      });
      let found = rows.filter(
        (r) =>
          matches(r, where) &&
          notNull.every((c) => r[c] != null) &&
          inLists.every(([c, values]) => values.includes(r[c])),
      );
      if (opts.orderBy) {
        const key = opts.orderBy;
        found = [...found].sort((a, b) => a[key] - b[key]);
        if (opts.orderDirection === "desc") found.reverse();
      }
      if (opts.limit) found = found.slice(0, opts.limit);
      return opts.columns ? found.map((r) => Object.fromEntries(opts.columns!.map((c) => [c, r[c] ?? null]))) : found;
    },
    async findOne(_t: string, where: Row) {
      return rows.find((r) => matches(r, where));
    },
    async insert(_t: string, data: Row) {
      rows.push({ id: rows.length + 1, ...data });
      return data;
    },
    async update(_t: string, where: Row, data: Row) {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return hit;
    },
  };
  return { db: db as never, rows };
}

const admin = (telegramUserId: number, extra: Row = {}): Row => ({
  id: telegramUserId,
  telegram_user_id: telegramUserId,
  telegram_chat_id: null,
  added_dt: telegramUserId,
  receives_alerts: 0,
  record_status: "A",
  ...extra,
});

const codeOf = (expected: string) => (err: unknown) => {
  assert.ok(err instanceof BaseException);
  assert.equal(err.code, expected);
  return true;
};

// ── Mappers ──

test("toTgAdminDto maps columns to camelCase", () => {
  const row = { telegram_user_id: 42, added_dt: 99, receives_alerts: 1, telegram_chat_id: null };
  assert.equal(toTgAdminDto({ ...row, telegram_chat_id: 7 }).hasStarted, true);
  assert.deepEqual(toTgAdminDto(row), {
    telegramUserId: 42,
    addedAt: 99,
    hasStarted: false,
    receivesAlerts: true,
  });
});

test("validateAdminBody: positive integer as number or numeric string", () => {
  assert.deepEqual(validateAdminBody({ telegramUserId: 123 }), { telegramUserId: 123 });
  assert.deepEqual(validateAdminBody({ telegramUserId: "456" }), { telegramUserId: 456 });
  assert.throws(() => validateAdminBody({}), codeOf("invalid_request_telegramUserId"));
  for (const bad of [0, -1, 1.5, "abc", "", true]) {
    assert.throws(() => validateAdminBody({ telegramUserId: bad }), codeOf("invalid_request_telegramUserId"));
  }
});

// ── Service ──

test("listAdmins returns active admins newest first, never removed ones", async () => {
  const { db } = fakeDb([admin(1), admin(3), admin(2, { record_status: "I" })]);
  const admins = await new TgBotService(db).listAdmins();
  assert.deepEqual(
    admins.map((a) => a.telegramUserId),
    [3, 1],
  );
});

test("addToWhitelist inserts, is idempotent, and reactivates a removed admin", async () => {
  const { db, rows } = fakeDb([admin(2, { record_status: "I", telegram_chat_id: 77 })]);
  const svc = new TgBotService(db);
  await svc.addToWhitelist(1);
  await svc.addToWhitelist(1);
  assert.equal(rows.filter((r) => r.telegram_user_id === 1).length, 1);
  await svc.addToWhitelist(2);
  assert.equal(rows.find((r) => r.telegram_user_id === 2)?.record_status, "A");
  assert.equal(rows.find((r) => r.telegram_user_id === 2)?.telegram_chat_id, 77);
});

test("removeFromWhitelist marks the row 'I' and reports whether anything changed", async () => {
  const { db, rows } = fakeDb([admin(1)]);
  const svc = new TgBotService(db);
  assert.equal(await svc.removeFromWhitelist(1), true);
  assert.equal(rows[0].record_status, "I");
  assert.equal(await svc.removeFromWhitelist(1), false);
  assert.equal(await svc.isWhitelisted(1), false);
});

test("storeAdminChatId only updates an active admin", async () => {
  const { db, rows } = fakeDb([admin(1), admin(2, { record_status: "I" })]);
  const svc = new TgBotService(db);
  await svc.storeAdminChatId(1, 500);
  await svc.storeAdminChatId(2, 600);
  assert.equal(rows[0].telegram_chat_id, 500);
  assert.equal(rows[1].telegram_chat_id, null);
});

// ── Recipients ──

test("alert chats: active, ticked and started the bot only; cached until an admin changes", async () => {
  clearAlertChatCache();
  const { db, rows } = fakeDb([
    admin(1, { telegram_chat_id: 11, receives_alerts: 1 }),
    admin(2, { telegram_chat_id: 22 }), // not ticked
    admin(3, { receives_alerts: 1 }), // never sent /start
    admin(4, { telegram_chat_id: 44, receives_alerts: 1, record_status: "I" }),
  ]);
  const svc = new TgBotService(db);
  assert.deepEqual(await svc.listAlertChatIdsCached(), [11]);

  rows[1].receives_alerts = 1; // behind the service's back: still cached
  assert.deepEqual(await svc.listAlertChatIdsCached(), [11]);

  await svc.setReceivesAlerts(2, true);
  assert.deepEqual(await svc.listAlertChatIdsCached(), [11, 22]);
  await svc.setReceivesAlerts(1, false);
  assert.deepEqual(await svc.listAlertChatIdsCached(), [22]);
  await svc.storeAdminChatId(3, 33);
  assert.deepEqual(await svc.listAlertChatIdsCached(), [22, 33]);
  await svc.removeFromWhitelist(2);
  assert.deepEqual(await svc.listAlertChatIdsCached(), [33]);
});

test("setReceivesAlerts: unknown or removed admin → 404; removing unticks, so re-adding stays unticked", async () => {
  const { db, rows } = fakeDb([admin(1, { receives_alerts: 1 }), admin(2, { record_status: "I" })]);
  const svc = new TgBotService(db);
  await assert.rejects(svc.setReceivesAlerts(2, true), codeOf("entity_not_found"));
  await assert.rejects(svc.setReceivesAlerts(9, true), codeOf("entity_not_found"));
  await svc.removeFromWhitelist(1);
  await svc.addToWhitelist(1);
  assert.equal(rows[0].record_status, "A");
  assert.equal(rows[0].receives_alerts, 0);
});

test("validateAdminAlertsBody: the flag must be a boolean", () => {
  assert.deepEqual(validateAdminAlertsBody({ telegramUserId: "5", receivesAlerts: false }), {
    telegramUserId: 5,
    receivesAlerts: false,
  });
  for (const receivesAlerts of [undefined, 1, "true"]) {
    assert.throws(
      () => validateAdminAlertsBody({ telegramUserId: 5, receivesAlerts }),
      codeOf("invalid_request_receivesAlerts"),
    );
  }
});

// ── HTTP ──

async function startApp(roles: string[], rows: Row[] = []) {
  process.env.JWT_SECRET = "test-secret";
  const { db } = fakeDb(rows);
  const app = express();
  app.use(express.json());
  // What MandatoryTokenFilter (JWT mount) would set.
  const fakeAuth: RequestHandler = (req, _res, next) => {
    (req as unknown as { user: unknown }).user = { id: 7, externalId: "tgOwner7", username: "u", roles };
    // and the step-up the admin site sends (`AdminStepUp.test.ts` covers going without)
    req.headers.cookie = "jwt_token=session";
    req.headers["x-admin-step-up"] = signStepUpToken("tgOwner7", "session");
    next();
  };
  app.use("/img/admin", express.json(), fakeAuth, cookieParser(), createTgBotController(db));
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/img`;
}

const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("HTTP: admin routes without SYSTEM_R5 → 403 forbidden_access", async () => {
  const base = await startApp([]);
  for (const res of [
    await fetch(`${base}/admin/list`),
    await post(`${base}/admin/add`, { telegramUserId: 1 }),
    await post(`${base}/admin/remove`, { telegramUserId: 1 }),
    await post(`${base}/admin/receives-alerts`, { telegramUserId: 1, receivesAlerts: true }),
  ]) {
    assert.equal(res.status, 403);
    assert.equal((await res.json()).data.code, "forbidden_access");
  }
});

test("HTTP: owner add without telegramUserId → 400; list → camelCase array", async () => {
  const base = await startApp([Roles.OWNER]);
  const bad = await post(`${base}/admin/add`, {});
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).data.code, "invalid_request_telegramUserId");
  const list = await fetch(`${base}/admin/list`);
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).data, []);
});

test("HTTP: owner ticks an admin; the list shows it; a non-admin → 404", async () => {
  const base = await startApp([Roles.OWNER], [admin(5)]);
  const ok = await post(`${base}/admin/receives-alerts`, { telegramUserId: 5, receivesAlerts: true });
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).data, { updated: true });
  const list = await fetch(`${base}/admin/list`);
  // the auto-increment id stays on the server
  assert.deepEqual((await list.json()).data, [
    { telegramUserId: 5, addedAt: 5, hasStarted: false, receivesAlerts: true },
  ]);
  const missing = await post(`${base}/admin/receives-alerts`, { telegramUserId: 6, receivesAlerts: true });
  assert.equal(missing.status, 404);
});
