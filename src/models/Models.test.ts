import { logger } from "../utils/logging/Logger.js";
import { test, describe, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express, { Router } from "express";
import { ControllerResponse, ResponseStatus } from "./responses/ControllerResponse.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { getUser, requireRole, route } from "../utils/RequestUtilities.js";
import * as consentMigration from "../migrations/20261227000000_add_consent_columns.js";
import * as publicUuidMigration from "../migrations/20261126000400_make_public_uuids_not_null.js";
import * as dropMcpMigration from "../migrations/20261126000000_drop_mcp_api_key.js";
import * as dropHdbMigration from "../migrations/20261126000100_drop_hdb_pphs_tables.js";
import * as tgImageOwnerMigration from "../migrations/20261126000200_add_created_by_id_to_tg_image.js";
import * as stripPphsMigration from "../migrations/20261126000300_strip_pphs_roles.js";
import * as analyticsReadKeyMigration from "../migrations/20261125000000_add_analytics_read_key.js";
import * as dropUserActivityMigration from "../migrations/20261202000000_drop_analytic_user_activity.js";
import * as createLogSubscriptionMigration from "../migrations/20260922000000_create_telegram_log_subscription.js";
import * as dropLogSubscriptionMigration from "../migrations/20261231000000_drop_telegram_log_subscription.js";
import * as receivesAlertsMigration from "../migrations/20261231000100_add_telegram_admin_receives_alerts.js";
import * as externalIdMigration from "../migrations/20261231000200_add_external_ids.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATABASES_DIR = join(HERE, "databases");
const MIGRATIONS_DIR = join(HERE, "..", "migrations");

// ── Row types (models/databases) ─────────────────────────────────────────────

const rowTypeFiles = readdirSync(DATABASES_DIR).filter((f) => f.endsWith(".ts"));

/** Tables that exist after replaying every migration's `up()` in order (CREATE adds, DROP removes, RENAME moves). */
function liveTablesFromMigrations(): Set<string> {
  const live = new Set<string>();
  const statement =
    /CREATE TABLE (?:IF NOT EXISTS )?`?(tb_\w+)`?|DROP TABLE (?:IF EXISTS )?`?(tb_\w+)`?|dropTable(?:IfExists)?\(\s*["'](tb_\w+)["']/g;
  for (const file of readdirSync(MIGRATIONS_DIR).sort()) {
    const source = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    const upStart = source.indexOf("export async function up");
    const downStart = source.indexOf("export async function down");
    const up = source.slice(upStart, downStart === -1 ? undefined : downStart);
    for (const match of up.matchAll(statement)) {
      if (match[1]) live.add(match[1]);
      else live.delete(match[2] ?? match[3]);
    }
    // A rename migration lists its `["from", "to"]` pairs above `up`.
    if (!up.includes("rename(")) continue;
    for (const [, from, to] of source.matchAll(/\["(tb_\w+)", "(tb_\w+)"\]/g)) {
      assert.ok(live.delete(from), `${file}: renames a missing table ${from}`);
      live.add(to);
    }
  }
  return live;
}

describe("models/databases row types", () => {
  test("each file is named after its table and exports exactly one ITB_<TABLE> interface", () => {
    for (const file of rowTypeFiles) {
      const table = file.replace(/\.ts$/, "");
      const source = readFileSync(join(DATABASES_DIR, file), "utf8");
      const exported = [...source.matchAll(/export (?:interface|type) (\w+)/g)].map((m) => m[1]);
      assert.deepEqual(exported, [`I${table.toUpperCase()}`], file);
    }
  });

  test("every row type belongs to a table that still exists after all migrations", () => {
    const live = liveTablesFromMigrations();
    // Sanity: the replay sees creates and drops (mcp key created then dropped; ss key created).
    assert.ok(live.has("tb_siri_api_key"));
    assert.ok(!live.has("tb_mcp_api_key"));
    assert.ok(!live.has("tb_suggestion_activity"));
    assert.ok(!live.has("tb_hdb_pphs"));
    assert.ok(!live.has("tb_hdb_pphs_coordinate"));
    for (const file of rowTypeFiles) {
      const table = file.replace(/\.ts$/, "");
      assert.ok(live.has(table), `${file}: no live ${table} table in src/migrations`);
    }
  });

  test("record_status is typed with RecordStatus, and no row type uses any", () => {
    for (const file of rowTypeFiles) {
      const source = readFileSync(join(DATABASES_DIR, file), "utf8");
      assert.doesNotMatch(source, /:\s*any\b/, file);
      const status = source.match(/record_status\??:\s*([^;]+);/);
      if (status) assert.match(status[1], /^RecordStatus\b/, file);
    }
  });
});

// ── D1 migration: public uuids NOT NULL ──────────────────────────────────────

describe("migration 20261126000400_make_public_uuids_not_null", () => {
  /** Records the SQL a migration step sends, without a database. */
  async function sqlOf(step: (knex: never) => Promise<void>): Promise<string[]> {
    const sent: string[] = [];
    await step({ raw: async (sql: string) => void sent.push(sql) } as never);
    return sent;
  }

  test("up: per table, backfill NULL uuids with UUID() first, then MODIFY to NOT NULL (same VARCHAR(36))", async () => {
    assert.deepEqual(await sqlOf(publicUuidMigration.up), [
      "UPDATE tb_budget_item SET uuid = UUID() WHERE uuid IS NULL",
      "ALTER TABLE tb_budget_item MODIFY COLUMN uuid VARCHAR(36) NOT NULL",
      "UPDATE tb_applepay_transaction SET uuid = UUID() WHERE uuid IS NULL",
      "ALTER TABLE tb_applepay_transaction MODIFY COLUMN uuid VARCHAR(36) NOT NULL",
    ]);
  });

  test("down: relaxes both columns back to NULL and leaves the data alone", async () => {
    assert.deepEqual(await sqlOf(publicUuidMigration.down), [
      "ALTER TABLE tb_budget_item MODIFY COLUMN uuid VARCHAR(36) NULL",
      "ALTER TABLE tb_applepay_transaction MODIFY COLUMN uuid VARCHAR(36) NULL",
    ]);
  });

  test("the type matches the columns' original definition (VARCHAR(36), added NULL with a unique key)", () => {
    for (const [file, key] of [
      ["20260919000000_add_uuid_to_budget_item.ts", "uq_budget_item_uuid"],
      ["20260919000100_add_uuid_category_to_applepay_transaction.ts", "uq_applepay_transaction_uuid"],
    ]) {
      const source = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      assert.match(source, /ADD COLUMN uuid VARCHAR\(36\) NULL AFTER id/, file);
      assert.match(source, new RegExp(`ADD UNIQUE KEY ${key} \\(uuid\\)`), file);
    }
  });
});

// ── Nov 2026 cleanup migrations (SQL recorded against a fake knex, no database) ──

/** A fake knex that records `raw()` SQL + bindings and `schema.dropTableIfExists()` calls. */
function recordingKnex() {
  const raw: { sql: string; bindings?: unknown[] }[] = [];
  const dropped: string[] = [];
  const knex = {
    raw: async (sql: string, bindings?: unknown[]) => void raw.push({ sql, bindings }),
    schema: { dropTableIfExists: async (table: string) => void dropped.push(table) },
  };
  return { knex: knex as never, raw, dropped, sql: () => raw.map((r) => r.sql.replace(/\s+/g, " ").trim()) };
}

describe("migration 20261126000000_drop_mcp_api_key", () => {
  test("up drops tb_mcp_api_key only", async () => {
    const rec = recordingKnex();
    await dropMcpMigration.up(rec.knex);
    assert.deepEqual(rec.dropped, ["tb_mcp_api_key"]);
    assert.equal(rec.raw.length, 0);
  });

  test("down recreates it with the same columns as the original create migration", async () => {
    const rec = recordingKnex();
    await dropMcpMigration.down(rec.knex);
    assert.equal(rec.raw.length, 1);
    const [sql] = rec.sql();
    assert.match(sql, /^CREATE TABLE IF NOT EXISTS tb_mcp_api_key/);
    const original = readFileSync(join(MIGRATIONS_DIR, "20261107000000_create_mcp_api_key.ts"), "utf8");
    for (const column of [
      "user_id",
      "api_key_hash",
      "key_hint",
      "name",
      "record_status",
      "created_dt",
      "created_by_id",
    ]) {
      assert.match(sql, new RegExp(`\\b${column}\\b`), column);
      assert.match(original, new RegExp(`\\b${column}\\b`), column);
    }
  });
});

describe("migration 20261126000100_drop_hdb_pphs_tables", () => {
  test("up drops the coordinate cache first, then tb_hdb_pphs, then clears the 'hdb' log toggles", async () => {
    const rec = recordingKnex();
    await dropHdbMigration.up(rec.knex);
    assert.deepEqual(rec.sql(), [
      "DROP TABLE IF EXISTS tb_hdb_pphs_coordinate",
      "DROP TABLE IF EXISTS tb_hdb_pphs",
      "DELETE FROM tb_telegram_log_subscription WHERE module_key = 'hdb'",
    ]);
  });

  test("down recreates both (empty) tables", async () => {
    const rec = recordingKnex();
    await dropHdbMigration.down(rec.knex);
    const sql = rec.sql();
    assert.equal(sql.length, 2);
    assert.match(sql[0], /^CREATE TABLE IF NOT EXISTS tb_hdb_pphs \(/);
    assert.match(sql[1], /^CREATE TABLE IF NOT EXISTS tb_hdb_pphs_coordinate \(/);
  });
});

describe("migration 20261231000000_drop_telegram_log_subscription", () => {
  test("up drops the table; down recreates it as the original create migration did", async () => {
    const up = recordingKnex();
    await dropLogSubscriptionMigration.up(up.knex);
    assert.deepEqual(up.sql(), ["DROP TABLE IF EXISTS tb_telegram_log_subscription"]);
    const down = recordingKnex();
    await dropLogSubscriptionMigration.down(down.knex);
    const create = recordingKnex();
    await createLogSubscriptionMigration.up(create.knex);
    assert.deepEqual(down.sql(), create.sql());
  });
});

describe("migration 20261231000100_add_telegram_admin_receives_alerts", () => {
  test("adds the column unticked, then ticks the admins who are active today", async () => {
    const up = recordingKnex();
    await receivesAlertsMigration.up(up.knex);
    assert.deepEqual(up.sql(), [
      "ALTER TABLE tb_telegram_admin ADD COLUMN receives_alerts BOOLEAN NOT NULL DEFAULT FALSE",
      "UPDATE tb_telegram_admin SET receives_alerts = TRUE WHERE record_status = ?",
    ]);
    assert.deepEqual(up.raw[1].bindings, ["A"]);
  });
});

describe("migration 20261231000200_add_external_ids", () => {
  const { planAnalyticsUserIds } = externalIdMigration;
  const account = (username: string, external_id: string, created_dt: number | string = 1_000) => ({
    username,
    external_id,
    created_dt,
  });
  const event = (id: number, user_id: string, created_at: number | string = 2_000) => ({ id, user_id, created_at });
  const plan = (...args: Parameters<typeof planAnalyticsUserIds>) => {
    const { convert, erase } = planAnalyticsUserIds(...args);
    return { convert: Object.fromEntries(convert), erase };
  };

  test("analytics plan: an account's later events take its external id, the rest are erased", () => {
    assert.deepEqual(
      plan(
        [
          event(1, "amy"),
          event(2, "amy", "1000"), // BIGINT may arrive as a string; the account's first moment counts
          event(3, "amy", 999), // before the account: the name was someone else's
          event(4, "Amy"), // compared exactly
          event(5, "gone"),
          event(6, "Kn0wnExt"), // already an external id
          event(7, "bob"),
        ],
        [account("amy", "amyExt01", "1000"), account("bob", "bobExt01")],
        new Set(["amyExt01", "bobExt01", "Kn0wnExt"]),
      ),
      { convert: { amyExt01: [1, 2], bobExt01: [7] }, erase: [3, 4, 5] },
    );
  });

  test("analytics plan: throws rather than erase when not one username would be converted", () => {
    const amy = account("amy", "amyExt01", 1_000);
    const cases: [string, Parameters<typeof planAnalyticsUserIds>][] = [
      ["seconds against milliseconds", [[event(1, "amy", 2), event(2, "gone", 2)], [amy], new Set()]],
      ["no username matches", [[event(1, "gone"), event(2, "Amy")], [amy], new Set()]],
      ["no active fnd account", [[event(1, "amy"), event(2, "bob")], [], new Set()]],
      ["beside ids already converted", [[event(1, "Kn0wnExt"), event(2, "gone")], [amy], new Set(["Kn0wnExt"])]],
    ];
    for (const [name, args] of cases) {
      assert.throws(
        () => planAnalyticsUserIds(...args),
        (err: Error) =>
          /none can be converted.*Nothing was erased\. Check/.test(err.message) && !/gone|bob/i.test(err.message),
        name,
      );
    }
    // nothing stored, or only external ids: nothing to doubt
    assert.deepEqual(plan([], [], new Set()), { convert: {}, erase: [] });
    assert.deepEqual(plan([event(1, "Kn0wnExt")], [], new Set(["Kn0wnExt"])), { convert: {}, erase: [] });
  });

  interface Data {
    users: Record<string, any>[];
    rsvps: Record<string, any>[];
    events: Record<string, any>[];
  }

  /** Just enough MySQL for this migration's statements. */
  function fakeKnex(data: Data) {
    const ran: string[] = [];
    const columns = new Set<string>();
    const indexes = new Set<string>();
    const rowsOf = (table: string) => (table === "tb_wedding_rsvp" ? data.rsvps : data.users);
    const knex: any = {
      schema: { hasColumn: async (table: string) => columns.has(table) },
      transaction: async (work: (trx: unknown) => Promise<unknown>) => work(knex),
      async raw(text: string, bindings: any[] = []) {
        const sql = text.replace(/\s+/g, " ").trim();
        ran.push(sql);
        const table = /(?:ALTER TABLE|UPDATE|FROM) (tb_\w+)/.exec(sql)![1];
        if (sql.includes("ADD COLUMN")) columns.add(table);
        else if (sql.includes("ADD UNIQUE KEY")) indexes.add(table);
        else if (sql.startsWith("SHOW INDEX")) return [indexes.has(table) ? [{}] : []];
        else if (sql.startsWith("SELECT id FROM")) return [rowsOf(table).filter((row) => !row.external_id)];
        else if (sql.startsWith("UPDATE") && table === "tb_analytics_event") {
          const [value, ...ids] = bindings;
          for (const row of data.events) if (ids.includes(row.id)) row.user_id = value;
        } else if (sql.startsWith("UPDATE")) {
          rowsOf(table).find((row) => row.id === bindings[1])!.external_id = bindings[0];
        } else if (sql.startsWith("SELECT id, user_id")) return [data.events.filter((row) => row.user_id)];
        else if (sql.startsWith("SELECT username")) {
          return [data.users.filter((row) => row.system === bindings[0] && row.record_status === bindings[1])];
        } else if (sql.startsWith("SELECT external_id")) return [data.users.filter((row) => row.external_id)];
        return [[]];
      },
    };
    return { knex: knex as never, ran };
  }

  const seed = (): Data => ({
    users: [
      { id: 1, username: "amy", system: "fnd", record_status: "A", created_dt: 1_000 },
      { id: 2, username: "old", system: "fnd", record_status: "D", created_dt: 1_000 },
      { id: 3, username: "zed", system: "other", record_status: "A", created_dt: 1_000 },
    ],
    rsvps: [{ id: 1 }, { id: 2, record_status: "D" }],
    events: [
      { id: 1, user_id: "amy", created_at: 2_000 },
      { id: 2, user_id: "old", created_at: 2_000 },
      { id: 3, user_id: "zed", created_at: 2_000 },
      { id: 4, user_id: null, created_at: 2_000 },
    ],
  });

  test("up: adds, backfills every row, indexes, rewrites analytics; safe to run again", async (t) => {
    const printed: string[] = [];
    t.mock.method(console, "log", (line: string) => void printed.push(line));
    const data = seed();
    const first = fakeKnex(data);
    await externalIdMigration.up(first.knex);

    const ids = [...data.users, ...data.rsvps].map((row) => row.external_id as string);
    for (const id of ids) assert.match(id, /^[A-Za-z0-9]{8}$/);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(
      data.events.map((row) => row.user_id),
      [data.users[0].external_id, null, null, null],
    );
    assert.deepEqual(printed, ["Analytics user ids: 1 converted to external ids, 2 erased"]);
    assert.equal(externalIdMigration.config.transaction, false);
    const ddl = first.ran.filter((sql) => sql.startsWith("ALTER"));
    assert.equal(ddl.length, 4);
    assert.ok(ddl.every((sql) => !/NOT NULL/.test(sql)));

    const events = data.events.map((row) => row.user_id);
    await externalIdMigration.up(first.knex);
    assert.equal(first.ran.filter((sql) => sql.startsWith("ALTER")).length, 4);
    assert.deepEqual(
      [...data.users, ...data.rsvps].map((row) => row.external_id),
      ids,
    );
    assert.deepEqual(
      data.events.map((row) => row.user_id),
      events,
    );
  });

  test("up: the guard aborts before anything is changed", async () => {
    const tooEarly = seed();
    tooEarly.events = [{ id: 1, user_id: "amy", created_at: 2 }];
    const noAccounts = seed();
    noAccounts.users = noAccounts.users.filter((row) => row.username !== "amy");

    for (const data of [tooEarly, noAccounts]) {
      const before = structuredClone(data);
      const { knex, ran } = fakeKnex(data);
      await assert.rejects(externalIdMigration.up(knex), /Nothing was erased/);
      assert.ok(
        ran.every((sql) => sql.startsWith("SELECT")),
        ran.join("\n"),
      );
      assert.deepEqual(data, before);
    }
  });

  test("up: an empty analytics table passes", async (t) => {
    const printed: string[] = [];
    t.mock.method(console, "log", (line: string) => void printed.push(line));
    await externalIdMigration.up(fakeKnex({ users: [], rsvps: [], events: [] }).knex);
    assert.deepEqual(printed, ["Analytics user ids: 0 converted to external ids, 0 erased"]);
  });

  test("up: no counts are printed for a rewrite that did not commit", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { knex } = fakeKnex(seed());
    (knex as any).transaction = async (work: (trx: unknown) => Promise<unknown>) => {
      await work(knex);
      throw new Error("commit failed");
    };
    await assert.rejects(externalIdMigration.up(knex), /commit failed/);
    assert.equal(log.mock.callCount(), 0);
  });
});

describe("migration 20261126000200_add_created_by_id_to_tg_image", () => {
  test("up adds a nullable created_by_id with an index; down removes both", async () => {
    const up = recordingKnex();
    await tgImageOwnerMigration.up(up.knex);
    assert.deepEqual(up.sql(), [
      "ALTER TABLE tb_tg_image ADD COLUMN created_by_id BIGINT NULL AFTER size_in_bytes, ADD KEY idx_tg_image_created_by_id (created_by_id)",
    ]);
    const down = recordingKnex();
    await tgImageOwnerMigration.down(down.knex);
    assert.deepEqual(down.sql(), [
      "ALTER TABLE tb_tg_image DROP KEY idx_tg_image_created_by_id, DROP COLUMN created_by_id",
    ]);
  });
});

describe("migration 20261126000300_strip_pphs_roles up()", () => {
  test("selects candidate rows by LIKE and updates only the rows whose roles actually change", async () => {
    const rows = [
      { id: 1, roles: '["SYSTEM_R5","PPHS_R5"]' },
      { id: 2, roles: '["NOT_PPHS_R5_LOOKALIKE"]' },
      { id: 3, roles: "not json PPHS_R4" },
      { id: 4, roles: '["PPHS_R4","PPHS_R5"]' },
    ];
    const selects: unknown[][] = [];
    const updates: { where: unknown; patch: unknown }[] = [];
    const knex = (table: string) => {
      assert.equal(table, "tb_aa_user");
      return {
        select: (...cols: string[]) => ({
          where: async (...args: unknown[]) => {
            selects.push([cols, ...args]);
            return rows;
          },
        }),
        where: (where: unknown) => ({
          update: async (patch: unknown) => void updates.push({ where, patch }),
        }),
      };
    };
    await stripPphsMigration.up(knex as never);
    assert.deepEqual(selects, [[["id", "roles"], "roles", "like", "%PPHS_R%"]]);
    assert.deepEqual(updates, [
      { where: { id: 1 }, patch: { roles: '["SYSTEM_R5"]' } },
      { where: { id: 4 }, patch: { roles: "[]" } },
    ]);
  });

  test("down is a no-op", async () => {
    await stripPphsMigration.down();
  });
});

describe("migration 20261125000000_add_analytics_read_key", () => {
  type Breakpoint = { key: string; maxWidth: number | null };
  const breakpointsOf = (rec: ReturnType<typeof recordingKnex>) =>
    JSON.parse(String(rec.raw.find((r) => r.sql.includes("breakpoints"))?.bindings?.[0])) as Breakpoint[];

  test("up adds read_key_hash CHAR(64) NULL and sets the dental-directory breakpoints to 460/820/1024", async () => {
    const rec = recordingKnex();
    await analyticsReadKeyMigration.up(rec.knex);
    assert.equal(
      rec.sql()[0],
      "ALTER TABLE tb_analytic_system ADD COLUMN read_key_hash CHAR(64) NULL AFTER allowed_origins",
    );
    assert.match(rec.sql()[1], /WHERE system_key = 'dental-directory'$/);
    assert.deepEqual(
      breakpointsOf(rec).map((b) => [b.key, b.maxWidth]),
      [
        ["sm", 460],
        ["md", 820],
        ["lg", 1024],
        ["xl", null],
      ],
    );
    assert.equal(typeof rec.raw[1].bindings?.[1], "number");
  });

  test("down restores the old breakpoints before dropping the column", async () => {
    const rec = recordingKnex();
    await analyticsReadKeyMigration.down(rec.knex);
    assert.deepEqual(
      breakpointsOf(rec).map((b) => [b.key, b.maxWidth]),
      [
        ["sm", 560],
        ["md", 860],
        ["lg", 1024],
        ["xl", null],
      ],
    );
    assert.equal(rec.sql()[1], "ALTER TABLE tb_analytic_system DROP COLUMN read_key_hash");
  });
});

describe("migration 20261227000000_add_consent_columns", () => {
  test("up adds both nullable columns to accounts and guests without backfilling; down drops them", async () => {
    const up = recordingKnex();
    await consentMigration.up(up.knex);
    const add = "ADD COLUMN consent_dt BIGINT NULL, ADD COLUMN consent_version VARCHAR(10) NULL";
    assert.deepEqual(up.sql(), [`ALTER TABLE tb_aa_auth_user ${add}`, `ALTER TABLE tb_guestbook_guest ${add}`]);
    const down = recordingKnex();
    await consentMigration.down(down.knex);
    const drop = "DROP COLUMN consent_dt, DROP COLUMN consent_version";
    assert.deepEqual(down.sql(), [`ALTER TABLE tb_aa_auth_user ${drop}`, `ALTER TABLE tb_guestbook_guest ${drop}`]);
  });
});

// ── ControllerResponse + route() over HTTP (in-process, no DB) ───────────────

describe("ControllerResponse via route()", () => {
  let server: Server;
  let baseUrl: string;
  const errors: string[] = [];

  before(async () => {
    mock.method(logger, "error", (_tag: string, message: string) => errors.push(message));
    const router = Router();
    router.get(
      "/ok",
      route("ModelsTest.GET /ok", "fallback", (_req, cr) => cr.ok<{ hello: string }>({ hello: "world" })),
    );
    router.get(
      "/not-found",
      route("ModelsTest.GET /not-found", "fallback", () => {
        throw new Exceptions.NotFound("Nothing here");
      }),
    );
    router.get(
      "/boom",
      route("ModelsTest.GET /boom", "Failed to boom", () => {
        throw new Error("db exploded");
      }),
    );
    router.get(
      "/owner",
      route("ModelsTest.GET /owner", "fallback", (req, cr) => {
        requireRole(req, "SYSTEM_R5");
        return cr.ok<{ id: number }>({ id: getUser(req).id });
      }),
    );
    router.get(
      "/teapot",
      route("ModelsTest.GET /teapot", "fallback", (_req, cr) => cr.result(418, "Teapot", "short")),
    );
    router.get("/api-key", (req, res) => {
      new ControllerResponse(req, res).badAuthorization("Invalid API key");
    });

    const app = express();
    app.use((_req, res, next) => {
      res.on("finish", () => errors.push(res.locals.errorDetail ?? ""));
      next();
    });
    app.use((req, _res, next) => {
      const roles = req.headers["x-test-roles"];
      if (typeof roles === "string") {
        req.user = { id: 7, username: "u", system: "s", roles: roles.split(","), lastLoggedInDt: null };
      }
      next();
    });
    app.use(router);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    mock.restoreAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function get(path: string, headers: Record<string, string> = {}) {
    errors.length = 0;
    const res = await fetch(`${baseUrl}${path}`, { headers });
    return { status: res.status, json: (await res.json()) as { code: number; status: string; data: any } };
  }

  test("ok → 200 envelope { code, status: Ok, data }", async () => {
    const { status, json } = await get("/ok");
    assert.equal(status, 200);
    assert.deepEqual(json, { code: 200, status: ResponseStatus.OK, data: { hello: "world" } });
  });

  test("typed exception → its status and the registry body", async () => {
    const { status, json } = await get("/not-found");
    assert.equal(status, 404);
    assert.equal(json.code, 404);
    assert.equal(json.data.code, "entity_not_found");
    assert.equal(json.data.message, "Nothing here");
  });

  test("untyped error → 500 Ko with the fallback (non-prd) and the cause kept for the request log", async () => {
    const { status, json } = await get("/boom");
    assert.equal(status, 500);
    assert.deepEqual(json, { code: 500, status: ResponseStatus.KO, data: "Failed to boom" });
    assert.match(errors.join(), /db exploded/);
  });

  test("requireRole on the plain Request: no user / wrong role → 403, right role → 200", async () => {
    assert.equal((await get("/owner")).status, 403);
    assert.equal((await get("/owner", { "x-test-roles": "KS_R3" })).status, 403);
    const { status, json } = await get("/owner", { "x-test-roles": "KS_R3,SYSTEM_R5" });
    assert.equal(status, 200);
    assert.deepEqual(json.data, { id: 7 });
  });

  test("result() answers with any status; badAuthorization() is a plain-string 401", async () => {
    assert.deepEqual((await get("/teapot")).json, { code: 418, status: "Teapot", data: "short" });
    const unauthorized = await get("/api-key");
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.json.data, "Invalid API key");
  });
});

describe("migration 20261202000000_drop_analytic_user_activity", () => {
  /** Column definitions of tb_analytic_user_activity's CREATE TABLE in `source`, whitespace-normalised. */
  const createOf = (source: string) => {
    const match = source.match(/CREATE TABLE (?:IF NOT EXISTS )?tb_analytic_user_activity \(([\s\S]*?)\) ENGINE/);
    assert.ok(match, "no CREATE TABLE tb_analytic_user_activity");
    return match[1].replace(/\s+/g, " ").trim();
  };

  test("up drops only tb_analytic_user_activity (idempotent)", async () => {
    const rec = recordingKnex();
    await dropUserActivityMigration.up(rec.knex);
    assert.deepEqual(rec.sql(), ["DROP TABLE IF EXISTS tb_analytic_user_activity"]);
    assert.deepEqual(rec.dropped, []);
  });

  test("down recreates the empty table with exactly the last schema (20260626000000)", async () => {
    const rec = recordingKnex();
    await dropUserActivityMigration.down(rec.knex);
    assert.equal(rec.raw.length, 1);
    assert.match(rec.sql()[0], /^CREATE TABLE IF NOT EXISTS tb_analytic_user_activity \(/);
    assert.match(rec.sql()[0], /ENGINE=InnoDB DEFAULT CHARSET=utf8mb4$/);
    const original = readFileSync(join(MIGRATIONS_DIR, "20260626000000_analytics_system_and_event_table.ts"), "utf8");
    // The source escapes the backticks around `system` inside its template literal.
    assert.equal(createOf(rec.raw[0].sql), createOf(original.replace(/\\`/g, "`")));
  });

  test("no migration in between touches the table, and its row type is gone", () => {
    assert.ok(!liveTablesFromMigrations().has("tb_analytic_user_activity"));
    const later = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".ts") && f.slice(0, 14) > "20260626000000" && f.slice(0, 14) < "20261202000000")
      .filter((f) => readFileSync(join(MIGRATIONS_DIR, f), "utf8").includes("tb_analytic_user_activity"));
    assert.deepEqual(later, []);
    assert.ok(!rowTypeFiles.includes("tb_analytic_user_activity.ts"));
  });
});
