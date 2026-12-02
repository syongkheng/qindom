import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { Time } from "../../constants/Time.js";
import { indexFileFor, treeFileFor, writeTraceToFile } from "./RequestLogFileWriter.js";
import { oldestKeptDate, pruneOldLogs, retainedDates } from "./LogRetention.js";
import { RequestLogStore } from "./RequestLogSearch.js";
import { trace } from "./Trace.js";
import { renderTrace } from "./TraceRender.js";
import { logDate } from "./LogTime.js";

/** 2026-12-01 12:00 in Singapore. */
const NOW = Date.UTC(2026, 11, 1, 4, 0, 0);
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "qindom-logs-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Writes one finished request the way trace.flush does. */
function writeRequest(startTime: number, requestId: string, method: string, url: string, status: number): void {
  const t = trace.create({ requestId, method, url, ip: "203.0.113.9" });
  t.startTime = startTime;
  trace.run(t, () => trace.response(status, { code: status, status: "x", data: null }));
  writeTraceToFile(t, renderTrace(t, 5).join("\n"), 5, dir);
}

describe("daily files + retention", () => {
  test("one tree and one index file per Singapore day", () => {
    // 2026-11-30 23:30 SGT and 2026-12-01 00:30 SGT land on different days
    writeRequest(Date.UTC(2026, 10, 30, 15, 30), "req_000000000001", "GET", "/todo", 200);
    writeRequest(Date.UTC(2026, 10, 30, 16, 30), "req_000000000002", "GET", "/todo", 200);
    assert.deepEqual(fs.readdirSync(dir).sort(), [
      "qindom-request-index.2026-11-30.jsonl",
      "qindom-request-index.2026-12-01.jsonl",
      "qindom-request-tree.2026-11-30.log",
      "qindom-request-tree.2026-12-01.log",
    ]);
    const index = JSON.parse(fs.readFileSync(indexFileFor("2026-12-01", dir), "utf-8").trim());
    assert.deepEqual(index, {
      t: Date.UTC(2026, 10, 30, 16, 30),
      id: "req_000000000002",
      m: "GET",
      p: "/todo",
      s: 200,
      d: 5,
    });
    assert.match(
      fs.readFileSync(treeFileFor("2026-12-01", dir), "utf-8"),
      /\[2026-12-01 00:30:00\.000\] HTTP GET \/todo/,
    );
  });

  test("7 days kept (today + 6), older daily files deleted, other files never touched", () => {
    assert.deepEqual(retainedDates(NOW), [
      "2026-12-01",
      "2026-11-30",
      "2026-11-29",
      "2026-11-28",
      "2026-11-27",
      "2026-11-26",
      "2026-11-25",
    ]);
    assert.equal(oldestKeptDate(NOW), "2026-11-25");
    for (let day = 0; day < 9; day++) {
      const date = logDate(NOW - day * Time.DAY_MS);
      fs.writeFileSync(treeFileFor(date, dir), "x");
      fs.writeFileSync(indexFileFor(date, dir), "");
    }
    const untouched = [
      "qindom-request-tree.log",
      "qindom-request-tree.1764000000000.log",
      "qindom.out.log",
      "notes.txt",
    ];
    for (const name of untouched) fs.writeFileSync(path.join(dir, name), "x");

    const deleted = pruneOldLogs(NOW, dir).sort();
    assert.deepEqual(deleted, [
      "qindom-request-index.2026-11-23.jsonl",
      "qindom-request-index.2026-11-24.jsonl",
      "qindom-request-tree.2026-11-23.log",
      "qindom-request-tree.2026-11-24.log",
    ]);
    const left = fs.readdirSync(dir);
    assert.equal(left.filter((n) => n.startsWith("qindom-request-tree.2026")).length, 7);
    for (const name of untouched) assert.ok(left.includes(name), name);
  });

  test("a missing directory is not an error", () => {
    assert.deepEqual(pruneOldLogs(NOW, path.join(dir, "nope")), []);
  });
});

describe("RequestLogStore (index-backed search)", () => {
  const at = (daysAgo: number, minute: number) => NOW - daysAgo * Time.DAY_MS + minute * Time.MINUTE_MS;

  function seed() {
    writeRequest(at(2, 0), "req_aaaaaaaaaaa1", "GET", "/todo", 200);
    writeRequest(at(2, 1), "req_aaaaaaaaaaa2", "POST", "/budget/x/update", 500);
    writeRequest(at(1, 0), "req_aaaaaaaaaaa3", "GET", "/auth/verification", 401);
    writeRequest(at(0, 0), "req_aaaaaaaaaaa4", "POST", "/todo", 200);
    writeRequest(at(0, 1), "req_aaaaaaaaaaa5", "GET", "/todo/missing", 404);
    writeRequest(at(0, 2), "req_aaaaaaaaaaa6", "POST", "/todo", 503);
  }
  const store = () => new RequestLogStore(dir, () => NOW);
  const ids = (items: { requestId: string | null }[]) => items.map((i) => i.requestId!.slice(-1));

  test("list: newest first across days, filtered by status class, method, path and day", () => {
    seed();
    assert.deepEqual(ids(store().list({}).items), ["6", "5", "4", "3", "2", "1"]);
    assert.deepEqual(ids(store().list({ status: "errors" }).items), ["6", "5", "3", "2"]);
    assert.deepEqual(ids(store().list({ status: "5xx" }).items), ["6", "2"]);
    assert.deepEqual(ids(store().list({ status: "4xx" }).items), ["5", "3"]);
    assert.deepEqual(ids(store().list({ method: "POST" }).items), ["6", "4", "2"]);
    assert.deepEqual(ids(store().list({ pathContains: "TODO" }).items), ["6", "5", "4", "1"]);
    assert.deepEqual(ids(store().list({ date: logDate(at(1, 0)) }).items), ["3"]);
    const first = store().list({ status: "errors" }).items[0];
    assert.deepEqual(first, {
      requestId: "req_aaaaaaaaaaa6",
      timestamp: "2026-12-01 12:02:00.000",
      method: "POST",
      path: "/todo",
      statusCode: 503,
    });
    assert.equal(store().list({}).retentionDays, 7);
  });

  test("list: cursor pages through everything exactly once", () => {
    seed();
    const seen: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < 10; page++) {
      const { items, nextCursor } = store().list({ limit: 2, before });
      seen.push(...ids(items));
      if (!nextCursor) break;
      before = nextCursor;
    }
    assert.deepEqual(seen, ["6", "5", "4", "3", "2", "1"]);
  });

  test("recent and summary", () => {
    seed();
    assert.deepEqual(ids(store().recent(2)), ["6", "5"]);
    const summary = store().summary();
    assert.equal(summary.length, 7);
    assert.deepEqual(summary[0], { date: "2026-12-01", total: 3, clientErrors: 1, serverErrors: 1 });
    assert.deepEqual(summary[2], { date: "2026-11-29", total: 2, clientErrors: 0, serverErrors: 1 });
  });

  test("find: opens only the indexed day's tree and returns the parsed entry", () => {
    seed();
    const [match] = store().find("req_aaaaaaaaaaa2");
    assert.equal(match.requestId, "req_aaaaaaaaaaa2");
    assert.equal(match.statusCode, 500);
    assert.equal(match.entry?.path, "/budget/x/update");
    assert.deepEqual(store().find("req_ffffffffffff"), []);
  });

  test("a torn last index line (crash mid-write) is skipped", () => {
    seed();
    fs.appendFileSync(indexFileFor(logDate(NOW), dir), '{"t":1,"id":"req_');
    assert.equal(store().list({}).items.length, 6);
  });
});

describe("RequestLogStore edge cases", () => {
  const at = (daysAgo: number, minute: number) => NOW - daysAgo * Time.DAY_MS + minute * Time.MINUTE_MS;
  const store = () => new RequestLogStore(dir, () => NOW);
  const ids = (items: { requestId: string | null }[]) => items.map((i) => i.requestId!.slice(-1));

  test("list: a page that ends exactly on the last match has no nextCursor", () => {
    writeRequest(at(0, 0), "req_bbbbbbbbbbb1", "GET", "/a", 200);
    writeRequest(at(0, 1), "req_bbbbbbbbbbb2", "GET", "/a", 200);
    const page = store().list({ limit: 2 });
    assert.deepEqual(ids(page.items), ["2", "1"]);
    assert.equal(page.nextCursor, null);
  });

  test("list: cursor paging with a filter visits each match once, across days", () => {
    writeRequest(at(3, 0), "req_bbbbbbbbbbb1", "GET", "/a", 500);
    writeRequest(at(3, 1), "req_bbbbbbbbbbb2", "GET", "/a", 200);
    writeRequest(at(1, 0), "req_bbbbbbbbbbb3", "GET", "/a", 404);
    writeRequest(at(0, 0), "req_bbbbbbbbbbb4", "GET", "/a", 200);
    writeRequest(at(0, 1), "req_bbbbbbbbbbb5", "GET", "/a", 502);
    const seen: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < 10; page++) {
      const { items, nextCursor } = store().list({ status: "errors", limit: 1, before });
      seen.push(...ids(items));
      if (!nextCursor) break;
      before = nextCursor;
    }
    assert.deepEqual(seen, ["5", "3", "1"]);
  });

  test("list: a day outside the retention window, or a cursor past it, returns nothing", () => {
    writeRequest(at(0, 0), "req_bbbbbbbbbbb1", "GET", "/a", 200);
    assert.deepEqual(store().list({ date: "2026-11-24" }).items, []);
    assert.deepEqual(store().list({ date: "2027-01-01" }).items, []);
    assert.deepEqual(store().list({ before: "2026-11-01:5" }).items, []);
  });

  test("list: limit is clamped to 1..100 even when called directly", () => {
    for (let i = 0; i < 3; i++) writeRequest(at(0, i), `req_bbbbbbbbbbb${i}`, "GET", "/a", 200);
    assert.equal(store().list({ limit: 0 }).items.length, 1);
    assert.equal(store().list({ limit: -10 }).items.length, 1);
    assert.equal(store().list({ limit: 1000 }).items.length, 3);
  });

  test("an unknown status (0) is listed under 'all' only, and counted in no error class", () => {
    const t = trace.create({ requestId: "req_bbbbbbbbbbb1", method: "GET", url: "/a", ip: "203.0.113.9" });
    t.startTime = at(0, 0);
    writeTraceToFile(t, renderTrace(t, 1).join("\n"), 1, dir);
    assert.deepEqual(
      store()
        .list({})
        .items.map((i) => i.statusCode),
      [null],
    );
    assert.deepEqual(store().list({ status: "errors" }).items, []);
    assert.deepEqual(store().summary()[0], { date: "2026-12-01", total: 1, clientErrors: 0, serverErrors: 0 });
  });

  test("the index stores the sanitised path: a capability token is neither listed nor searchable", () => {
    writeRequest(at(0, 0), "req_bbbbbbbbbbb1", "GET", "/house/view/3f1c2a9e-secret?pin=1234", 200);
    const [item] = store().list({}).items;
    assert.equal(item.path, "/house/view/[Redacted]?pin=%5BRedacted%5D");
    assert.deepEqual(store().list({ pathContains: "secret" }).items, []);
    assert.doesNotMatch(fs.readFileSync(indexFileFor(logDate(NOW), dir), "utf-8"), /secret|1234/);
    assert.doesNotMatch(fs.readFileSync(treeFileFor(logDate(NOW), dir), "utf-8"), /secret|1234/);
  });

  test("find: falls back to scanning every retained tree when the index lacks the id", () => {
    writeRequest(at(2, 0), "req_bbbbbbbbbbb1", "GET", "/a", 200);
    fs.rmSync(indexFileFor(logDate(at(2, 0)), dir));
    const [match] = store().find("req_bbbbbbbbbbb1");
    assert.equal(match?.requestId, "req_bbbbbbbbbbb1");
    assert.equal(match?.statusCode, 200);
  });

  test("an empty or missing log directory → empty list, 7 zero-count days, no matches", () => {
    const empty = new RequestLogStore(path.join(dir, "missing"), () => NOW);
    assert.deepEqual(empty.list({}), { items: [], nextCursor: null, retentionDays: 7 });
    assert.equal(empty.summary().length, 7);
    assert.ok(empty.summary().every((d) => d.total === 0));
    assert.deepEqual(empty.find("req_bbbbbbbbbbb1"), []);
    assert.deepEqual(empty.recent(5), []);
  });
});
