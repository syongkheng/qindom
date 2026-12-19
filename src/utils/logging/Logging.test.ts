import { describe, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { TELEGRAM_LOG_MODULES, TELEGRAM_LOG_MODULE_KEYS, resolveModuleKey } from "./TelegramLogModules.js";
import {
  TelegramLogSubscriptionService,
  clearTelegramLogSubscriptionCaches,
} from "./TelegramLogSubscriptionService.js";
import { TelegramLogSender } from "./TelegramLogSender.js";
import { TELEGRAM_BOT_TOKEN_ENV } from "../TelegramUtilities.js";
import { createRoutes } from "../../app.js";
import type KnexSqlUtilities from "../KnexSqlUtilities.js";
import type { CameraService } from "../../camera/Camera.service.js";

// ── Module registry ──

describe("TelegramLogModules", () => {
  test("every Express prefix in the route table (app.ts) maps to a module key", () => {
    const prefixes = createRoutes({} as KnexSqlUtilities, {} as CameraService).map(([prefix]) => prefix);
    assert.ok(prefixes.length > 15, "route table not found");
    for (const prefix of prefixes) assert.ok(resolveModuleKey(prefix), `no Telegram log module for ${prefix}`);
  });

  test("routes resolve by longest prefix; house covers both house prefixes", () => {
    assert.equal(resolveModuleKey("/contact/abc/update"), "contact");
    assert.equal(resolveModuleKey("/house-layout/1"), "house");
    assert.equal(resolveModuleKey("/house/share"), "house");
    assert.equal(resolveModuleKey("/house/view/tok"), "house");
    assert.equal(resolveModuleKey("/camera/device"), "camera");
    assert.equal(resolveModuleKey("/v2/ss/ap/sms"), "siri-shortcut");
    assert.equal(resolveModuleKey("/contactX"), null);
    assert.equal(resolveModuleKey("/nope"), null);
  });

  test("admin listing has one row per key with every prefix", () => {
    const keys = TELEGRAM_LOG_MODULE_KEYS.map((m) => m.key);
    assert.equal(new Set(keys).size, keys.length);
    assert.equal(new Set(TELEGRAM_LOG_MODULES.map((m) => m.key)).size, keys.length);
    assert.deepEqual(TELEGRAM_LOG_MODULE_KEYS.find((m) => m.key === "house")?.paths, ["/house-layout", "/house"]);
    assert.deepEqual(TELEGRAM_LOG_MODULE_KEYS.find((m) => m.key === "siri-shortcut")?.paths, ["/v2/ss"]);
  });
});

// ── Subscription service (fake DB) ──

type Row = Record<string, unknown>;

function fakeDb(chats: Row[], overrides: Row[] = []) {
  const calls: { op: string; args: unknown[] }[] = [];
  const db = {
    async raw(sql: string, bindings: unknown[]) {
      calls.push({ op: "raw", args: [sql, bindings] });
      return sql.includes("tb_telegram_admin") ? chats : overrides.filter((o) => o.record_status === "A");
    },
    async findOne(_t: string, where: Row, columns: readonly string[]) {
      calls.push({ op: "findOne", args: [where, columns] });
      const row = overrides.find((o) => Object.entries(where).every(([k, v]) => o[k] === v));
      return row ? Object.fromEntries(columns.map((c) => [c, row[c]])) : undefined;
    },
    async update(_t: string, where: Row, data: Row) {
      calls.push({ op: "update", args: [where, data] });
      return [];
    },
    async insert(_t: string, data: Row) {
      calls.push({ op: "insert", args: [data] });
      overrides.push({ id: 99, record_status: "A", ...data });
      return data;
    },
  };
  return { db: db as never, calls };
}

describe("TelegramLogSubscriptionService", () => {
  beforeEach(() => clearTelegramLogSubscriptionCaches());

  const chats = [
    { telegram_user_id: 1, telegram_chat_id: 11 },
    { telegram_user_id: 2, telegram_chat_id: 22 },
  ];

  test("matrix: every module defaults to on; active overrides apply per chat", async () => {
    const { db, calls } = fakeDb(chats, [
      { chat_id: 11, module_key: "contact", is_enabled: 0, record_status: "A" },
      { chat_id: 22, module_key: "auth", is_enabled: 0, record_status: "D" },
    ]);
    const matrix = await new TelegramLogSubscriptionService(db).listMatrix();
    assert.equal(matrix.modules, TELEGRAM_LOG_MODULE_KEYS);
    assert.deepEqual(
      matrix.chats.map((c) => [c.chatId, c.label]),
      [
        [11, "User 1"],
        [22, "User 2"],
      ],
    );
    assert.equal(matrix.chats[0].enabled.contact, false);
    assert.equal(matrix.chats[0].enabled.auth, true);
    assert.equal(matrix.chats[1].enabled.auth, true);
    assert.equal(Object.keys(matrix.chats[1].enabled).length, TELEGRAM_LOG_MODULE_KEYS.length);
    // Status is a binding, never inlined.
    for (const call of calls.filter((c) => c.op === "raw")) {
      assert.ok(!String(call.args[0]).includes("'A'"));
      assert.deepEqual(call.args[1], ["A"]);
    }
  });

  test("subscribed chat ids are cached", async () => {
    const { db, calls } = fakeDb(chats);
    const svc = new TelegramLogSubscriptionService(db);
    assert.deepEqual(await svc.listSubscribedChatIdsCached(), [11, 22]);
    assert.deepEqual(await svc.listSubscribedChatIdsCached(), [11, 22]);
    assert.equal(calls.length, 1);
  });

  test("setEnabled inserts the first override, updates an existing one, and refreshes the cache", async () => {
    const overrides: Row[] = [];
    const { db, calls } = fakeDb(chats, overrides);
    const svc = new TelegramLogSubscriptionService(db);
    assert.equal(await svc.isEnabled(11, "contact"), true);

    await svc.setEnabled(11, "contact", false);
    assert.equal(calls.filter((c) => c.op === "insert").length, 1);
    assert.equal(await svc.isEnabled(11, "contact"), false);

    await svc.setEnabled(11, "contact", true);
    const update = calls.find((c) => c.op === "update")!;
    assert.deepEqual(update.args[0], { id: 99 });
    assert.equal((update.args[1] as Row).is_enabled, 1);
    assert.equal(await svc.isEnabled(11, "contact"), true);
    // Lookups select only what they need and filter on the active status.
    const lookups = calls.filter((c) => c.op === "findOne");
    assert.deepEqual(lookups[0].args, [{ chat_id: 11, module_key: "contact", record_status: "A" }, ["is_enabled"]]);
    assert.deepEqual(lookups[1].args[1], ["id"]);
  });
});

// ── Log sender ──

describe("TelegramLogSender", () => {
  async function sendWith(token: string): Promise<{ url: string; body: Record<string, unknown> }[]> {
    const previousToken = process.env[TELEGRAM_BOT_TOKEN_ENV];
    const realFetch = globalThis.fetch;
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response("{}", { status: sent.length > 1 ? 500 : 200 }); // a failed send never throws
    }) as typeof fetch;
    process.env[TELEGRAM_BOT_TOKEN_ENV] = token;
    try {
      TelegramLogSender.send([11, 22], "GET /a<b> 200");
      await new Promise((resolve) => setImmediate(resolve));
      return sent;
    } finally {
      globalThis.fetch = realFetch;
      if (previousToken === undefined) delete process.env[TELEGRAM_BOT_TOKEN_ENV];
      else process.env[TELEGRAM_BOT_TOKEN_ENV] = previousToken;
    }
  }

  test("with a token, the escaped line goes to each chat", async (t) => {
    t.mock.method(console, "warn", () => {});
    const sent = await sendWith("tok");
    assert.deepEqual(
      sent.map((s) => s.body.chat_id),
      [11, 22],
    );
    assert.equal(sent[0].url, "https://api.telegram.org/bottok/sendMessage");
    assert.equal(sent[0].body.text, "<code>GET /a&lt;b&gt; 200</code>");
  });

  test("without a token nothing is sent", async () => {
    assert.deepEqual(await sendWith(""), []);
  });
});
