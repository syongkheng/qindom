import { afterEach, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Time } from "../../constants/Time.js";
import { logDay, RequestLogStore, requestLogStore } from "./RequestLogStore.js";
import { logger } from "./Logger.js";
import { sanitizeError, sanitizePath } from "./LogSanitizer.js";
import { RequestLogQuery, RequestLogRecord, RequestLogStatus } from "./RequestLog.types.js";

// Noon in Singapore on 2026-12-20.
const NOW = Date.parse("2026-12-20T04:00:00Z");

let dir: string;
let clock: number;

const store = (maxDayBytes?: number) => new RequestLogStore({ dir, maxDayBytes, now: () => clock });

const record = (id: string, over: Partial<RequestLogRecord> = {}): RequestLogRecord => ({
  t: clock,
  id,
  method: "GET",
  path: "/applepay",
  status: 200,
  errorCode: null,
  ms: 3,
  ip: "1.2.3.4",
  ...over,
});

const query = (over: Partial<RequestLogQuery> = {}): RequestLogQuery => ({
  status: RequestLogStatus.ALL,
  limit: 50,
  ...over,
});

const ids = async (logs: RequestLogStore, over: Partial<RequestLogQuery> = {}) =>
  (await logs.search(query(over))).items.map((item) => item.id);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qindom-request-logs-"));
  clock = NOW;
});

afterEach(() => {
  mock.restoreAll();
  rmSync(dir, { recursive: true, force: true });
});

describe("RequestLogStore", () => {
  test("one JSON line per request, in the Singapore day's file", async () => {
    clock = Date.parse("2026-12-19T16:30:00Z"); // 00:30 on the 20th in Singapore
    await store().append(record("req_1", { userId: "Ab3dE9fG" }));
    assert.deepEqual(readdirSync(dir), ["requests-2026-12-20.jsonl"]);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "requests-2026-12-20.jsonl"), "utf8")), {
      ...record("req_1", { userId: "Ab3dE9fG" }),
    });
  });

  test("tests, and any run without a dir, keep nothing", async () => {
    await requestLogStore.append(record("req_1"));
    await new RequestLogStore({ dir: null }).append(record("req_1"));
    assert.deepEqual(await requestLogStore.search(query()), { items: [], nextCursor: null });
    assert.deepEqual(await requestLogStore.summary(), { days: [] });
  });

  test("error text is masked, loses query strings and is capped; long paths are cut", async () => {
    const logs = store();
    const error = `fetch https://api.example.com/x?key=abc123 failed for bob@example.com password=hunter2 ${"word ".repeat(1000)}`;
    await logs.append(record("req_1", { status: 500, error, path: `/${"p".repeat(900)}` }));
    const [item] = (await logs.search(query())).items;
    assert.ok(item.error!.startsWith("fetch https://api.example.com/x failed for b**@example.com password=[Redacted]"));
    assert.equal(item.error!.length, 4000);
    assert.equal(item.path.length, 500);
    assert.equal(sanitizeError("plain message"), "plain message");
  });

  test("newest first across days, paged by a cursor that new lines don't move", async () => {
    const logs = store();
    clock = NOW - Time.DAY_MS;
    await logs.append(record("old_1"));
    await logs.append(record("old_2"));
    clock = NOW;
    await logs.append(record("new_1"));
    await logs.append(record("new_2"));

    const first = await logs.search(query({ limit: 3 }));
    assert.deepEqual(
      first.items.map((item) => item.id),
      ["new_2", "new_1", "old_2"],
    );
    assert.equal(first.nextCursor, "2026-12-19:1");
    await logs.append(record("new_3"));
    assert.deepEqual(await ids(logs, { cursor: { date: "2026-12-19", line: 1 } }), ["old_1"]);
    assert.deepEqual(await ids(logs, { date: "2026-12-19" }), ["old_2", "old_1"]);
    assert.equal((await logs.search(query({ limit: 5 }))).nextCursor, null);
  });

  test("filters by status, method, path and free text", async () => {
    const logs = store();
    await logs.append(record("req_ok"));
    await logs.append(record("req_404", { status: 404, errorCode: "entity_not_found", method: "POST" }));
    await logs.append(record("req_500", { status: 500, path: "/house/layout", error: "ER_DUP_ENTRY", ip: "9.9.9.9" }));

    assert.deepEqual(await ids(logs, { status: "errors" }), ["req_500", "req_404"]);
    assert.deepEqual(await ids(logs, { status: "4xx" }), ["req_404"]);
    assert.deepEqual(await ids(logs, { status: "5xx" }), ["req_500"]);
    assert.deepEqual(await ids(logs, { method: "POST" }), ["req_404"]);
    assert.deepEqual(await ids(logs, { path: "HOUSE" }), ["req_500"]);
    for (const q of ["REQ_404", "not_found"]) assert.deepEqual(await ids(logs, { q }), ["req_404"], q);
    for (const q of ["dup_entry", "9.9.9", "layout"]) assert.deepEqual(await ids(logs, { q }), ["req_500"], q);
  });

  test("keeps 7 days: older files are deleted on the next day's first line, and never read", async () => {
    for (const day of ["2026-12-13", "2026-12-14"]) writeFileSync(join(dir, `requests-${day}.jsonl`), "");
    writeFileSync(join(dir, "qindom.out.log"), "PM2's own");
    const logs = store();
    assert.deepEqual(
      (await logs.summary()).days.map((day) => day.date),
      ["2026-12-14"],
    );
    await logs.append(record("req_1"));
    assert.deepEqual(readdirSync(dir).sort(), [
      "qindom.out.log",
      "requests-2026-12-14.jsonl",
      "requests-2026-12-20.jsonl",
    ]);
  });

  test("a full day drops successes first, errors a little later, and says so once", async () => {
    const warn = mock.method(logger, "warn", () => {});
    const size = Buffer.byteLength(`${JSON.stringify(record("req_1"))}\n`);
    const logs = store(size * 4);
    for (let i = 0; i < 6; i++) await logs.append(record(`req_${i}`));
    await logs.append(record("err_1", { status: 500 }));
    for (let i = 0; i < 3; i++) await logs.append(record("err_2", { status: 500 }));
    assert.deepEqual(await ids(logs), ["err_1", "req_3", "req_2", "req_1", "req_0"]);
    assert.equal(warn.mock.callCount(), 1);
    // a restart counts what is already in the file
    await store(size * 4).append(record("req_9"));
    assert.equal((await ids(logs)).length, 5);
  });

  test("found by external id; a numeric user id in an older line is never returned", async () => {
    const logs = store();
    await logs.append(record("req_new", { userId: "Ab3dE9fG" }));
    const old = { ...record("req_old"), userId: 7 };
    appendFileSync(join(dir, `requests-${logDay(clock)}.jsonl`), `${JSON.stringify(old)}\n`);
    assert.deepEqual(await ids(logs, { q: "ab3de9fg" }), ["req_new"]);
    const { items } = await logs.search(query());
    assert.deepEqual(
      items.map((item) => [item.id, item.userId]),
      [
        ["req_old", undefined],
        ["req_new", "Ab3dE9fG"],
      ],
    );
    assert.ok(!("userId" in items[0]));
  });

  test("a damaged line is skipped, and the summary follows the file", async () => {
    const logs = store();
    await logs.append(record("req_1", { status: 401 }));
    appendFileSync(join(dir, `requests-${logDay(clock)}.jsonl`), '{"t":1,"id":"req_cut\n');
    assert.deepEqual(await ids(logs), ["req_1"]);
    assert.deepEqual((await logs.summary()).days, [{ date: "2026-12-20", total: 1, clientErrors: 1, serverErrors: 0 }]);
    await logs.append(record("req_2", { status: 502 }));
    assert.deepEqual((await logs.summary()).days, [{ date: "2026-12-20", total: 2, clientErrors: 1, serverErrors: 1 }]);
  });
});

describe("sanitizePath", () => {
  test("decoded control characters can't split or disguise a line", () => {
    assert.equal(sanitizePath("/a%0D%0Ab%1B%5B31m%E2%80%A8c%00"), "/ab[31mc");
    assert.equal(sanitizePath("/house%0A/view/secret"), "/house/view/[Redacted]");
  });
});
