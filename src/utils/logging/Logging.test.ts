import { describe, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { trace } from "./Trace.js";
import { renderCompact, renderTrace, TelegramLogMessage } from "./TraceRender.js";
import { RequestTrace } from "./Trace.types.js";
import { parseRequestLogEntry } from "./RequestLogParser.js";
import { TELEGRAM_LOG_MODULES, TELEGRAM_LOG_MODULE_KEYS, resolveModuleKey } from "./TelegramLogModules.js";
import {
  TelegramLogSubscriptionService,
  clearTelegramLogSubscriptionCaches,
} from "./TelegramLogSubscriptionService.js";
import { buildLogAlertHtml, setupTelegramLogSender } from "./TelegramLogSender.js";
import { TELEGRAM_BOT_TOKEN_ENV } from "../TelegramUtilities.js";
import { createRoutes } from "../../app.js";
import type KnexSqlUtilities from "../KnexSqlUtilities.js";
import type { CameraService } from "../../camera/Camera.service.js";

/** 2026-12-01 13:45:07.042 in Singapore. */
const START = Date.UTC(2026, 11, 1, 5, 45, 7, 42);

function newTrace(extra: Partial<RequestTrace> = {}): RequestTrace {
  const t = trace.create({
    requestId: "req_0123456789ab",
    method: "POST",
    url: "/todo/abc/update?x=1",
    ip: "203.0.113.9",
  });
  return Object.assign(t, { startTime: START }, extra);
}

// ── Output format (a contract: RequestLogParser and fndom's Log Searcher read it) ──

describe("request tree format", () => {
  test("golden: the rendered tree is byte-for-byte the format the Log Searcher has always read", () => {
    const t = newTrace({ payload: { title: "Milk" } });
    trace.run(t, () => {
      trace.step("VALIDATION", "General headers", (step) => step.line("(M) 'user-agent' ✅"));
      trace.enterController();
      trace.step("SERVICE", "Update task", (step) => {
        trace.sql("tb_todo_task.update()", 3);
        step.done("updated");
      });
      trace.response(200, { code: 200, status: "Ok", data: { id: "abc" } });
    });
    // Durations are measured: pin them for the comparison
    for (const event of t.events) event.durationMs = 1;

    assert.equal(
      renderTrace(t, 42).join("\n"),
      [
        "",
        "[2026-12-01 13:45:07.042] HTTP POST /todo/abc/update?x=1",
        "│ RequestId : req_0123456789ab",
        "│ IP        : 203.0.113.9",
        '│ Payload   : {"title":"Milk"}',
        "",
        "│ ── middleware",
        "├─ VALIDATION General headers",
        "│  ├─ (M) 'user-agent' ✅",
        "│  └─ 1ms",
        "",
        "│ ── service",
        "├─ SERVICE    Update task",
        "│  ├─ tb_todo_task.update() - 3ms",
        "│  ├─ updated",
        "│  └─ 1ms",
        "",
        "└─ RESPONSE 200 ✅",
        "   └─ {",
        '     "code": 200,',
        '     "status": "Ok",',
        '     "data": {',
        '       "id": "abc"',
        "     }",
        "   }",
        "",
        "Duration: 42ms",
        "",
      ].join("\n"),
    );
  });

  test("header, fields, stages, children, detail, durations, stack and response survive a round trip", () => {
    const t = newTrace({ payload: { title: "Milk", done: true } });
    trace.run(t, () => {
      trace.step("VALIDATION", "General headers", (step) => step.line("(M) 'user-agent' ok"));
      trace.enterController();
      trace.step("VALIDATION", "Request body", (step) => {
        step.line("(O) 'title' string ok");
        step.done("1 field");
      });
      trace.step("SQL", "Update task", (step) => {
        trace.sql("tb_todo_task.update()", 3);
        step.done("updated");
      });
      trace.error("TodoController.POST /:id/update", new Error("db exploded"));
      trace.response(500, { code: 500, status: "Ko", data: "Failed" });
    });

    const entry = parseRequestLogEntry(renderTrace(t, 42).join("\n"));
    assert.ok(entry);
    assert.equal(entry.requestId, "req_0123456789ab");
    assert.equal(entry.method, "POST");
    assert.equal(entry.path, "/todo/abc/update?x=1");
    assert.equal(entry.ip, "203.0.113.9");
    assert.deepEqual(JSON.parse(entry.payload!), { title: "Milk", done: true });
    assert.equal(entry.statusCode, 500);
    assert.equal(entry.statusText, "Internal Server Error");
    assert.deepEqual(JSON.parse(entry.response!), { code: 500, status: "Ko", data: "Failed" });
    assert.equal(entry.durationMs, 42);

    assert.deepEqual(
      entry.events.map((e) => [e.stage, e.type, e.message]),
      [
        ["middleware", "VALIDATION", "General headers"],
        ["controller", "VALIDATION", "Request body"],
        ["service", "SQL", "Update task"],
        ["controller", "ERROR", "Unhandled exception in TodoController.POST /:id/update"],
      ],
    );
    assert.deepEqual(entry.events[0].lines, ["(M) 'user-agent' ok"]);
    assert.deepEqual(entry.events[1].lines, ["(O) 'title' string ok", "1 field"]);
    assert.deepEqual(entry.events[2].lines, ["tb_todo_task.update() - 3ms", "updated"]);
    assert.equal(typeof entry.events[2].durationMs, "number");
    const error = entry.events[3];
    assert.equal(error.isError, true);
    assert.deepEqual(error.lines, ["Error: db exploded"]);
    assert.ok(error.stack.length > 0);
    assert.ok(error.stack.every((frame) => frame.startsWith("at ")));
    assert.ok(
      error.stack.some((frame) => frame.includes("src/utils/logging/Logging.test.ts")),
      "project frame kept",
    );
  });

  test("a success body over the line cap is truncated in the log but still parses", () => {
    const t = newTrace({ method: "GET", path: "/todo" });
    trace.run(t, () =>
      trace.response(200, { data: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, i])) }),
    );
    const entry = parseRequestLogEntry(renderTrace(t, 1).join("\n"));
    assert.equal(entry?.statusCode, 200);
    assert.match(entry!.response!, /… \(\d+ more lines\)$/);
    assert.deepEqual(entry!.events, []);
  });

  test("Telegram line: access-log shape in Singapore time, path only, link to the Log Searcher", () => {
    const t = newTrace({ statusCode: 201 });
    const { html, logSearcherUrl } = renderCompact(t);
    assert.equal(html, '<code>203.0.113.9 - - [01/Dec/2026 13:45:07] "POST /todo/abc/update HTTP/1.1" 201 -</code>');
    assert.match(logSearcherUrl!, /\/admin\/log-searcher\?requestId=req_0123456789ab$/);
  });
});

// ── The trace API ──

describe("trace", () => {
  test("outside a request every call is a no-op and step callbacks still run", async () => {
    assert.equal(trace.current(), undefined);
    assert.equal(
      trace.step("SERVICE", "x", (step) => {
        step.line("ignored");
        step.done("ignored");
        return 7;
      }),
      7,
    );
    assert.equal(await trace.step("SERVICE", "y", async () => 8), 8);
    trace.note("WARN", "nothing");
    trace.sql("tb.find()", 1);
    trace.line("nothing");
    trace.error("X", new Error("nothing"));
    trace.response(200, {});
  });

  test("a throwing step is marked failed, timed, and the error is rethrown unchanged", async () => {
    const t = newTrace();
    const boom = new TypeError("boom");
    await trace.run(t, async () => {
      await assert.rejects(
        trace.step("SERVICE", "Async fail", async () => {
          throw boom;
        }),
        (err) => err === boom,
      );
      assert.throws(
        () =>
          trace.step("SERVICE", "Sync fail", () => {
            throw boom;
          }),
        (err) => err === boom,
      );
    });
    for (const event of t.events) {
      assert.equal(event.success, false);
      assert.equal(event.detail, "threw TypeError");
      assert.equal(typeof event.durationMs, "number");
    }
  });

  test("stages: middleware until enterController, then by type; a forced stage wins", () => {
    const t = newTrace();
    trace.run(t, () => {
      trace.note("VALIDATION", "a");
      trace.enterController();
      trace.note("VALIDATION", "b");
      trace.note("SERVICE", "c");
      trace.step("VALIDATION", "d", () => undefined, { stage: "middleware" });
    });
    assert.deepEqual(
      t.events.map((e) => e.stage),
      ["middleware", "controller", "service", "middleware"],
    );
  });

  test("concurrent requests and parallel steps keep their own SQL lines (AsyncLocalStorage)", async () => {
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const fakeQuery = async (label: string, ms: number) => {
      await delay(ms);
      trace.sql(label, ms);
    };
    const a = newTrace({ requestId: "req_aaaaaaaaaaaa" });
    const b = newTrace({ requestId: "req_bbbbbbbbbbbb" });
    await Promise.all([
      trace.run(a, () =>
        Promise.all([
          trace.step("SERVICE", "A1", () => fakeQuery("tb_a1.find()", 5)),
          trace.step("SERVICE", "A2", async () => {
            await fakeQuery("tb_a2.find()", 1);
            await fakeQuery("tb_a2.update()", 3);
          }),
        ]),
      ),
      trace.run(b, () => trace.step("SERVICE", "B1", () => fakeQuery("tb_b1.find()", 2))),
    ]);
    const lines = (t: RequestTrace) =>
      Object.fromEntries(t.events.map((e) => [e.message, e.children.map((c) => c.replace(/ - \d+ms$/, ""))]));
    assert.deepEqual(lines(a), { A1: ["tb_a1.find()"], A2: ["tb_a2.find()", "tb_a2.update()"] });
    assert.deepEqual(lines(b), { B1: ["tb_b1.find()"] });
  });

  test("within() re-enters a trace lost across a callback (multer-style); outside() leaves it", async () => {
    const t = newTrace();
    await trace.run(t, async () => {
      await trace.outside(async () => {
        await tick();
        assert.equal(trace.current(), undefined);
        trace.within(t, () => trace.note("SERVICE", "after the stream"));
      });
    });
    assert.deepEqual(
      t.events.map((e) => e.message),
      ["after the stream"],
    );
  });

  test("every recorded string is sanitised on entry", () => {
    const t = trace.create({
      requestId: "req_0123456789ab",
      method: "POST",
      url: "/house/view/3f1c2a9e-1111-2222-3333-444455556666?email=alice@example.com",
      ip: "203.0.113.9",
      payload: { name: "Jessica Tan", contactNumber: "+6591234567", nric: "S1234567A", pin: "1234" },
    });
    trace.run(t, () => {
      trace.step("SERVICE", "Send mail to bob@example.com", (step) => {
        step.line("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl");
        step.done("phone 91234567");
      });
      trace.error("X", new Error('insert failed {"password":"hunter2"} for S7654321Z'));
      trace.response(200, { username: "yongkheng", email: "carol@example.com" });
    });
    const text = renderTrace(t, 1).join("\n");
    for (const raw of [
      "3f1c2a9e-1111",
      "alice@example.com",
      "Jessica",
      "91234567",
      "S1234567A",
      '1234"',
      "bob@example.com",
      "eyJhbGciOiJIUzI1NiJ9",
      "hunter2",
      "S7654321Z",
      "yongkheng",
      "carol@example.com",
    ]) {
      assert.ok(!text.includes(raw), `${raw} leaked:\n${text}`);
    }
    assert.match(text, /\/house\/view\/\[Redacted\]/);
    assert.match(text, /J\*{6} T\*{2}/);
    assert.match(text, /b\*{2}@example\.com/);
    assert.match(text, /\*{5}321Z/);
    assert.match(text, /"pin":"\[Redacted\]"/);
    assert.equal(t.ip, "203.0.113.9", "IPs are kept");
  });

  test("error bodies keep their server-authored data.message; a user's message field is reduced to a length", () => {
    const t = newTrace();
    trace.run(t, () =>
      trace.response(400, {
        code: 400,
        status: "X",
        data: { code: "invalid_request_email", message: "Missing field - email" },
      }),
    );
    assert.equal((t.response as { data: { message: string } }).data.message, "Missing field - email");
    const u = newTrace();
    trace.run(u, () => trace.response(200, { message: "Hi it's Jessica, call me" }));
    assert.deepEqual(u.response, { message: "[Redacted 24 chars]" });
  });

  test("error(): the wrapped driver error's code and sanitised message are the cause", () => {
    const t = newTrace();
    const driver = Object.assign(new Error("insert into `tb_aa_user` …"), {
      code: "ER_DUP_ENTRY",
      sqlMessage: "Duplicate entry 'alice@example.com-fnd' for key 'username_system_active'",
    });
    const wrapped = Object.assign(new Error("Insert failed: ER_DUP_ENTRY"), { cause: driver });
    trace.run(t, () => trace.error("X", wrapped));
    assert.equal(
      t.events[0].detail,
      "Error: Insert failed: ER_DUP_ENTRY (cause: Error ER_DUP_ENTRY: Duplicate entry '[Redacted]' for key 'username_system_active')",
    );
  });

  test("rejected(): a typed exception records its name, code and the line that threw it", () => {
    const t = newTrace();
    const err = Object.assign(new Error("Nope"), { name: "EntityNotFoundException", code: "entity_not_found" });
    trace.run(t, () => trace.rejected(err, "TodoController.GET /"));
    assert.equal(t.events[0].type, "WARN");
    assert.equal(t.events[0].message, "EntityNotFoundException in TodoController.GET /");
    assert.equal(t.events[0].detail, "entity_not_found");
    assert.match(t.events[0].children[0], /src\/utils\/logging\/Logging\.test\.ts:\d+/);
  });

  test("omitResponseBody: log routes don't re-log log data", () => {
    const t = newTrace();
    trace.run(t, () => {
      trace.omitResponseBody();
      trace.response(200, [{ raw: "a whole log entry" }]);
    });
    assert.equal(t.response, "[omitted: log data]");
  });
});

// ── Module registry ──

describe("TelegramLogModules", () => {
  test("every Express prefix in the route table (app.ts) maps to a module key", () => {
    const prefixes = createRoutes({} as KnexSqlUtilities, {} as CameraService).map(([prefix]) => prefix);
    assert.ok(prefixes.length > 20, "route table not found");
    for (const prefix of prefixes) assert.ok(resolveModuleKey(prefix), `no Telegram log module for ${prefix}`);
  });

  test("routes resolve by longest prefix; house covers both house prefixes", () => {
    assert.equal(resolveModuleKey("/todo/abc/update"), "todo");
    assert.equal(resolveModuleKey("/house-layout/1"), "house");
    assert.equal(resolveModuleKey("/house/share"), "house");
    assert.equal(resolveModuleKey("/house/view/tok"), "house");
    assert.equal(resolveModuleKey("/camera/device"), "camera");
    assert.equal(resolveModuleKey("/pdca/enquiry"), "pdca");
    assert.equal(resolveModuleKey("/v2/ss/ap/sms"), "siri-shortcut");
    assert.equal(resolveModuleKey("/todoX"), null);
    assert.equal(resolveModuleKey("/nope"), null);
  });

  test("admin listing has one row per key with every prefix", () => {
    const keys = TELEGRAM_LOG_MODULE_KEYS.map((m) => m.key);
    assert.equal(new Set(keys).size, keys.length);
    assert.equal(new Set(TELEGRAM_LOG_MODULES.map((m) => m.key)).size, keys.length);
    assert.deepEqual(TELEGRAM_LOG_MODULE_KEYS.find((m) => m.key === "house")?.paths, ["/house-layout", "/house"]);
    assert.deepEqual(TELEGRAM_LOG_MODULE_KEYS.find((m) => m.key === "siri-shortcut")?.paths, ["/v1/ss", "/v2/ss"]);
  });
});

// ── Subscription service (fake DB) ──

type Row = Record<string, unknown>;

function fakeDb(chats: Row[], overrides: Row[] = []) {
  const calls: { op: string; args: unknown[] }[] = [];
  const db = {
    async raw(sql: string, bindings: unknown[]) {
      calls.push({ op: "raw", args: [sql, bindings] });
      return sql.includes("tb_tg_stats_whitelist") ? chats : overrides.filter((o) => o.record_status === "A");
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
      { chat_id: 11, module_key: "todo", is_enabled: 0, record_status: "A" },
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
    assert.equal(matrix.chats[0].enabled.todo, false);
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
    assert.equal(await svc.isEnabled(11, "todo"), true);

    await svc.setEnabled(11, "todo", false);
    assert.equal(calls.filter((c) => c.op === "insert").length, 1);
    assert.equal(await svc.isEnabled(11, "todo"), false);

    await svc.setEnabled(11, "todo", true);
    const update = calls.find((c) => c.op === "update")!;
    assert.deepEqual(update.args[0], { id: 99 });
    assert.equal((update.args[1] as Row).is_enabled, 1);
    assert.equal(await svc.isEnabled(11, "todo"), true);
    // Lookups select only what they need and filter on the active status.
    const lookups = calls.filter((c) => c.op === "findOne");
    assert.deepEqual(lookups[0].args, [{ chat_id: 11, module_key: "todo", record_status: "A" }, ["is_enabled"]]);
    assert.deepEqual(lookups[1].args[1], ["id"]);
  });

  test("records one service step in the active request trace", async () => {
    const { db } = fakeDb(chats);
    const t = newTrace({ stage: "controller" });
    await trace.run(t, () => new TelegramLogSubscriptionService(db).listMatrix());
    assert.deepEqual(
      t.events.map((e) => [e.type, e.stage]),
      [["SERVICE", "service"]],
    );
  });
});

// ── Log sender ──

describe("TelegramLogSender", () => {
  test("public Log Searcher URLs become a link; localhost ones a copyable code; both escaped", () => {
    assert.equal(
      buildLogAlertHtml({ html: "<code>x</code>", logSearcherUrl: "https://awense.com/l?requestId=a&b" }),
      '<code>x</code>\n<a href="https://awense.com/l?requestId=a&amp;b">View Verbose Logs</a>',
    );
    assert.equal(
      buildLogAlertHtml({ html: "x", logSearcherUrl: "http://localhost:5173/l?requestId=a" }),
      "x\nView Verbose Logs: <code>http://localhost:5173/l?requestId=a</code>",
    );
    assert.equal(
      buildLogAlertHtml({ html: "x", logSearcherUrl: "https://localhost/l" }),
      "x\nView Verbose Logs: <code>https://localhost/l</code>",
    );
    assert.equal(buildLogAlertHtml({ html: "x" }), "x");
  });

  test("with a token, alerts go to each chat; a failed send never throws", async () => {
    const previousToken = process.env[TELEGRAM_BOT_TOKEN_ENV];
    const realFetch = globalThis.fetch;
    const sent: { url: string; chatId: unknown }[] = [];
    let status = 200;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(input), chatId: JSON.parse(String(init?.body)).chat_id });
      return new Response("{}", { status });
    }) as typeof fetch;
    process.env[TELEGRAM_BOT_TOKEN_ENV] = "tok";
    let registered: ((m: TelegramLogMessage, chatId: number) => void) | null = null;
    const realSet = trace.setLogSender;
    trace.setLogSender = (fn) => {
      registered = fn;
    };
    try {
      setupTelegramLogSender();
      assert.ok(registered);
      const send = registered as (m: TelegramLogMessage, chatId: number) => void;
      send({ html: "a" }, 11);
      status = 500;
      send({ html: "b" }, 22); // non-OK → console warning only
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(
        sent.map((s) => s.chatId),
        [11, 22],
      );
      assert.equal(sent[0].url, "https://api.telegram.org/bottok/sendMessage");
    } finally {
      trace.setLogSender = realSet;
      globalThis.fetch = realFetch;
      if (previousToken === undefined) delete process.env[TELEGRAM_BOT_TOKEN_ENV];
      else process.env[TELEGRAM_BOT_TOKEN_ENV] = previousToken;
    }
  });

  test("without a token no sender is registered", () => {
    const previousToken = process.env[TELEGRAM_BOT_TOKEN_ENV];
    process.env[TELEGRAM_BOT_TOKEN_ENV] = "";
    let registered = false;
    const realSet = trace.setLogSender;
    trace.setLogSender = () => {
      registered = true;
    };
    try {
      setupTelegramLogSender();
      assert.equal(registered, false);
    } finally {
      trace.setLogSender = realSet;
      if (previousToken === undefined) delete process.env[TELEGRAM_BOT_TOKEN_ENV];
      else process.env[TELEGRAM_BOT_TOKEN_ENV] = previousToken;
    }
  });
});
