import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Knex } from "knex";
import KnexSqlUtilities from "./KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";

type Call = { conn: string; table?: string; op: string; args: unknown[] };

/**
 * Minimal stand-in for a knex instance (or a trx: same shape). Records every terminal call with the
 * connection name, so a test can tell whether a statement ran on the root connection or the trx.
 */
function fakeKnex(conn: string, calls: Call[], opts: { failRaw?: Error; rows?: unknown[] } = {}): Knex {
  const builder = (table: string) => {
    const qb = {
      where: () => qb,
      select: () => qb,
      first: () => qb,
      toQuery: () => `select * from ${table}`,
      async update(data: unknown) {
        calls.push({ conn, table, op: "update", args: [data] });
        return 2;
      },
      then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
        calls.push({ conn, table, op: "select", args: [] });
        return Promise.resolve(opts.rows ?? []).then(resolve, reject);
      },
    };
    return qb;
  };
  const knex = Object.assign(builder, {
    raw(sql: string, bindings: unknown[]) {
      calls.push({ conn, op: "raw", args: [sql, bindings] });
      return {
        toQuery: () => sql,
        then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
          const result = opts.failRaw ? Promise.reject(opts.failRaw) : Promise.resolve([opts.rows ?? []]);
          return result.then(resolve, reject);
        },
      };
    },
    async transaction<T>(cb: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
      calls.push({ conn, op: "begin", args: [] });
      try {
        const out = await cb(fakeKnex("trx", calls, opts) as unknown as Knex.Transaction);
        calls.push({ conn, op: "commit", args: [] });
        return out;
      } catch (err) {
        calls.push({ conn, op: "rollback", args: [] });
        throw err;
      }
    },
  });
  return knex as unknown as Knex;
}

describe("KnexSqlUtilities.raw / findOne", () => {
  test("raw failure stays a plain Error (500) with the driver error kept as cause", async () => {
    const driverError = Object.assign(new Error("Unknown column 'x'"), { code: "ER_BAD_FIELD_ERROR" });
    const db = new KnexSqlUtilities(fakeKnex("root", [], { failRaw: driverError }));
    await assert.rejects(db.raw("SELECT x", []), (err: Error & { cause?: unknown }) => {
      assert.equal(err.message, "Raw query failed: Unknown column 'x'");
      assert.equal(err.cause, driverError);
      return true;
    });
  });

  test("raw passes bindings through, returns the rows", async () => {
    const calls: Call[] = [];
    const db = new KnexSqlUtilities(fakeKnex("root", calls, { rows: [{ n: 1 }] }));
    let rows: unknown;
    {
      rows = await db.raw<{ n: number }[]>("SELECT ? AS n", ["secret@example.com"]);
    }
    assert.deepEqual(rows, [{ n: 1 }]);
    assert.deepEqual(calls[0].args, ["SELECT ? AS n", ["secret@example.com"]]);
  });

  test("a driver error's message keeps the code, never the SQL values", async () => {
    const driverError = Object.assign(
      new Error("insert into `tb_aa_auth_user` (`email`) values ('bob@example.com') - Duplicate"),
      {
        code: "ER_DUP_ENTRY",
        sqlMessage: "Duplicate entry 'bob@example.com-fnd' for key 'tb_aa_auth_user.username_system_active'",
      },
    );
    const db = new KnexSqlUtilities(fakeKnex("root", [], { failRaw: driverError }));
    await assert.rejects(db.raw("SELECT 1", []), (err: Error) => {
      assert.equal(
        err.message,
        "Raw query failed: ER_DUP_ENTRY: Duplicate entry '[Redacted]' for key 'tb_aa_auth_user.username_system_active'",
      );
      return true;
    });
  });
});

describe("KnexSqlUtilities.transaction / updateMany", () => {
  test("commits when the work resolves, and the work's statements run on the transaction", async () => {
    const calls: Call[] = [];
    const db = new KnexSqlUtilities(fakeKnex("root", calls));
    const matched = await db.transaction((tx) =>
      tx.updateMany<{ id: number; name: string }>("t", { id: 1 }, { name: "x" }),
    );
    assert.equal(matched, 2);
    assert.deepEqual(
      calls.map((c) => [c.conn, c.op]),
      [
        ["root", "begin"],
        ["trx", "update"],
        ["root", "commit"],
      ],
    );
  });

  test("rolls back when the work throws, passing the error on unchanged", async () => {
    const calls: Call[] = [];
    const db = new KnexSqlUtilities(fakeKnex("root", calls));
    const refusal = new Exceptions.InvalidLoginCredentials();
    await assert.rejects(
      db.transaction(async () => {
        throw refusal;
      }),
      (err) => err === refusal,
    );
    assert.equal(calls.at(-1)!.op, "rollback");
  });

  test("updateMany refuses an unfiltered update", async () => {
    const calls: Call[] = [];
    const db = new KnexSqlUtilities(fakeKnex("root", calls));
    await assert.rejects(db.updateMany<{ name: string }>("t", {}, { name: "x" }), /Unfiltered update of t/);
    assert.deepEqual(calls, []);
  });
});
