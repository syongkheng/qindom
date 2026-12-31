import { after, before, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { colourEnabled, createLogRef, logger, LogLevel, paint, runWithLogRef } from "./Logger.js";
import { hideLibraryFrames } from "./StackFrames.js";
import { ABORT_ANSWER_WAIT_MS, RestRequestLogger } from "../../middlewares/RestRequestLogger.js";
import { ControllerResponse } from "../../models/responses/ControllerResponse.js";
import express from "express";
import { setTimeout as sleep } from "node:timers/promises";
import { describeError, describeFailure } from "./ErrorDetail.js";
import { requestSource } from "./RequestSource.js";
import { REDACTED } from "./LogSanitizer.js";
import { createApp } from "../../app.js";
import { Exceptions } from "../../exceptions/AppExceptions.js";
import type KnexSqlUtilities from "../KnexSqlUtilities.js";
import type { CameraService } from "../../camera/Camera.service.js";
import { registerUpgradeRoutes, rejectUpgrade, HttpStatus } from "../WebSocketUtilities.js";
import { requestLogStore } from "./RequestLogStore.js";
import { RequestLogRecord } from "./RequestLog.types.js";

/** Everything printed while `run` runs, one string per write, without the timestamp. */
async function capture(run: () => unknown): Promise<{ out: string[]; err: string[] }> {
  const printed = { out: [] as string[], err: [] as string[] };
  const strip = (text: string) => text.replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} /, "");
  const log = mock.method(console, "log", (text: string) => printed.out.push(strip(text)));
  const error = mock.method(console, "error", (text: string) => printed.err.push(strip(text)));
  const warn = mock.method(console, "warn", () => assert.fail("only ERROR may go to stderr"));
  try {
    await run();
  } finally {
    log.mock.restore();
    error.mock.restore();
    warn.mock.restore();
  }
  return printed;
}

describe("requestSource", () => {
  const cases: [string | undefined, string | undefined, string, string][] = [
    ["https://awense.com", undefined, "/x", "main"],
    ["https://www.awense.com", undefined, "/x", "main"],
    ["https://budget.awense.com", undefined, "/x", "budget"],
    ["https://Admin.Awense.com:443", "https://other.example/", "/x", "admin"],
    ["http://localhost:5173", undefined, "/x", "localhost"],
    ["https://evil.example", undefined, "/x", "evil.example"],
    ["https://notawense.com", undefined, "/x", "notawense.com"],
    [undefined, "https://wedding.awense.com/rsvp?pin=1234", "/x", "wedding"],
    ["null", undefined, "/x", "direct"],
    ["not a url", undefined, "/x", "direct"],
    [undefined, undefined, "/v2/ss/ap/sms", "shortcut"],
    [undefined, undefined, "/camera/device/register", "phone"],
    [undefined, undefined, "/camera/ws/phone", "phone"],
    [undefined, undefined, "/connectivity", "health"],
    [undefined, undefined, "/v2/ssx", "direct"],
    ["https://fndom.awense.com", undefined, "/v2/ss/ap/sms", "fndom"],
  ];

  test("Origin, else Referer, else what was called, else direct", () => {
    for (const [origin, referer, path, expected] of cases) {
      assert.equal(requestSource({ origin, referer, path }), expected, `${origin} ${referer} ${path}`);
    }
  });

  test("a header is untrusted: no control characters, capped length", () => {
    const label = requestSource({ origin: `https://${"a".repeat(80)}.example\u001b\n`, path: "/x" });
    assert.ok(label.length <= 40, label);
    assert.doesNotMatch(label, /[\u0000-\u001f]/);
  });
});

describe("logger", () => {
  test("only ERROR goes to stderr; an error outside a request gets its own ref on every line", async () => {
    const printed = await capture(() => {
      logger.info("server", "started");
      logger.warn("Mailer", "slow");
      logger.error("crashGuard", "boom\nError: boom\n    at x");
    });
    assert.deepEqual(printed.out, [" INFO server | started", " WARN Mailer | slow"]);
    assert.equal(printed.err.length, 1, "one write, so entries don't interleave");
    const [first, ...rest] = printed.err[0].split("\n");
    const ref = /^ERROR crashGuard \| boom \| (err_[0-9a-f]{12})$/.exec(first)?.[1];
    assert.ok(ref, first);
    assert.deepEqual(rest, [`  ${ref} | Error: boom`, `  ${ref} |     at x`]);
  });

  test("inside a request every line carries the request's ref", async () => {
    const ref = createLogRef("req");
    const printed = await capture(
      () =>
        new Promise<void>((done) =>
          runWithLogRef(ref, () =>
            setImmediate(() => {
              logger.warn("Mailer", "slow");
              logger.error("Mailer", "down");
              done();
            }),
          ),
        ),
    );
    assert.deepEqual(printed.out, [` WARN Mailer | slow | ${ref}`]);
    assert.deepEqual(printed.err, [`ERROR Mailer | down | ${ref}`]);
  });

  test("messages are sanitised and lose terminal escapes", async () => {
    const printed = await capture(() =>
      logger.error("Mailer", "\u001b[2Jto alice@example.com at https://x.example/a?key=abc password=hunter2"),
    );
    assert.match(printed.err[0], /to a\*{4}@example\.com at https:\/\/x\.example\/a password=\[Redacted\]/);
    assert.doesNotMatch(printed.err[0], /\u001b|hunter2|key=abc/);
  });

  test("colour: on in dev and prd (PM2 is not a terminal), off in tests or with NO_COLOR", () => {
    assert.equal(colourEnabled("prd", undefined), true);
    assert.equal(colourEnabled("dev_log", undefined), true);
    assert.equal(colourEnabled("unknown", undefined), false);
    assert.equal(colourEnabled("prd", "1"), false);
    assert.equal(colourEnabled(), false);
  });

  test("coloured, the level and a request's status are one span, so both stay searchable", () => {
    assert.equal(paint(LogLevel.ERROR, "ERROR 500", true), "\u001b[31mERROR 500\u001b[0m");
    assert.equal(paint(LogLevel.WARN, "WARN 401", true), " \u001b[33mWARN 401\u001b[0m");
    assert.equal(paint(LogLevel.WARN, "WARN 401", false), " WARN 401");
  });

  test("a request entry is written as given, its detail lines prefixed with the ref", async () => {
    const printed = await capture(() => logger.request(LogLevel.ERROR, 500, "GET  /x", "req_1", "Error: a\n    at b"));
    assert.deepEqual(printed.err, ["ERROR 500 GET  /x\n  req_1 | Error: a\n  req_1 |     at b"]);
  });
});

describe("describeError", () => {
  test("the stack, then each cause; loops end", () => {
    const root = new Error("socket closed");
    const wrapped = Object.assign(new Error("insert failed"), { cause: root });
    Object.assign(root, { cause: wrapped });
    const text = describeError(wrapped);
    assert.match(text, /^Error: insert failed\n\s+at /);
    assert.equal(text.split("Caused by: ").length, 2);
    assert.match(text, /Caused by: Error: socket closed\n/);
    assert.equal(describeError("plain"), "plain");
  });

  test("a driver error keeps its code and masked message, never its SQL", () => {
    const driver = Object.assign(new Error("insert into `t` values ('bob') - Duplicate entry 'bob' for key 'u'"), {
      code: "ER_DUP_ENTRY",
      sqlMessage: "Duplicate entry 'bob' for key 'u'",
    });
    const text = describeError(Object.assign(new Error("Insert failed"), { cause: driver }));
    assert.ok(text.includes(`Caused by: ER_DUP_ENTRY: Duplicate entry '${REDACTED}' for key 'u'`), text);
    assert.doesNotMatch(text, /bob|insert into/);
  });
});

describe("describeFailure", () => {
  const coded = (message: string, code: string, cause?: unknown) =>
    Object.assign(new Error(message, { cause }), { code });

  test("a Telegram failure names the code found down its causes", () => {
    const refused = coded("connect ETIMEDOUT 1.2.3.4:443", "ETIMEDOUT");
    const unresolved = coded("getaddrinfo ENOTFOUND api.telegram.org", "ENOTFOUND");
    const failed = new TypeError("fetch failed", { cause: new AggregateError([unresolved, refused]) });
    assert.equal(
      describeFailure(coded("EFATAL: fetch failed", "EFATAL", failed)),
      "EFATAL: fetch failed (ENOTFOUND, ETIMEDOUT)",
    );
    const single = new TypeError("fetch failed", { cause: unresolved });
    assert.equal(describeFailure(coded("EFATAL: fetch failed", "EFATAL", single)), "EFATAL: fetch failed (ENOTFOUND)");
  });

  test("without codes, the causes' messages; loops end; a plain value is itself", () => {
    const closed = new Error("other side closed");
    const wrapped = new TypeError("fetch failed", { cause: closed });
    Object.assign(closed, { cause: wrapped });
    assert.equal(describeFailure(wrapped), "fetch failed (other side closed)");
    assert.equal(describeFailure(new Error("Request failed")), "Request failed");
    assert.equal(describeFailure("boom"), "boom");
  });

  test("a bot token in a URL is never printed", () => {
    const token = "7123456789:AAHfakeFakeFakeFakeFakeFakeFakeFake12";
    const cause = new Error(`request to https://api.telegram.org/bot${token}/sendMessage failed`);
    const text = describeFailure(new Error("EFATAL: fetch failed", { cause }));
    assert.ok(text.includes("api.telegram.org"), text);
    assert.ok(!text.includes("AAHfake") && !text.includes("7123456789:"), text);
  });
});

describe("hideLibraryFrames", () => {
  const ours = "    at run (/srv/qindom/src/a.js:1:1)";
  const library = "    at next (/srv/qindom/node_modules/router/lib/route.js:157:13)";
  const node = "    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)";

  test("library and Node frames are counted, not printed, in each cause's run", () => {
    const stack = ["Error: a", ours, library, node, "Caused by: Error: b", library, ours].join("\n");
    assert.deepEqual(hideLibraryFrames(stack).split("\n"), [
      "Error: a",
      ours,
      "    (2 library frames hidden)",
      "Caused by: Error: b",
      ours,
      "    (1 library frame hidden)",
    ]);
  });

  test("a run with none of ours is kept whole", () => {
    const stack = ["Error: connect", node, "    at node:net:1000:1", "Caused by: x", library].join("\n");
    assert.equal(hideLibraryFrames(stack), stack);
  });

  test("printed errors are trimmed", async () => {
    const printed = await capture(() => logger.error("x", ["Error: a", ours, library].join("\n")));
    assert.doesNotMatch(printed.err[0], /node_modules/);
    assert.match(printed.err[0], /1 library frame hidden/);
  });
});

// A real server and a client that gives up, one request at a time.
describe("a client that leaves before the answer", () => {
  const records: RequestLogRecord[] = [];
  let server: http.Server;
  let port = 0;
  /** The handler of the request in flight, and what lets it answer. */
  let arrived: (cr: ControllerResponse) => void = () => {};
  let closed: () => void = () => {};

  before(async () => {
    mock.method(requestLogStore, "append", async (record: RequestLogRecord) => void records.push(record));
    const app = express();
    app.use(RestRequestLogger);
    app.use((req, res) => {
      res.on("close", () => setImmediate(closed));
      arrived(new ControllerResponse(req, res));
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    mock.restoreAll();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** Sends a request, leaves while the handler holds it, then runs `later` with that handler's response. */
  async function leave(later: (cr: ControllerResponse) => void) {
    records.length = 0;
    return capture(async () => {
      const handled = new Promise<ControllerResponse>((resolve) => (arrived = resolve));
      const gone = new Promise<void>((resolve) => (closed = resolve));
      const req = http.get({ port, path: "/slow", agent: false });
      req.on("error", () => {});
      const cr = await handled;
      req.destroy();
      await gone;
      later(cr);
    });
  }

  test("logged once, when the handler answers", async () => {
    const printed = await leave((cr) => {
      assert.equal(records.length, 0, "not before the handler is done");
      cr.ok<null>(null);
    });
    assert.deepEqual(printed.err, []);
    assert.equal(printed.out.length, 1);
    assert.match(printed.out[0], /^ WARN 200 GET  \/slow .* \| client_aborted \| req_/);
    assert.equal(records.length, 1);
    assert.deepEqual([records[0].status, records[0].errorCode], [200, "client_aborted"]);
  });

  test("a handler that then fails: one ERROR entry with its stack, not a second log", async () => {
    const printed = await leave((cr) => void cr.ko("failed", { source: "test", error: new Error("late failure") }));
    assert.deepEqual(printed.out, []);
    assert.equal(printed.err.length, 1);
    assert.match(printed.err[0], /^ERROR 500 GET  \/slow .* \| client_aborted: Error: late failure \| req_/);
    assert.match(printed.err[0], /\| Error: late failure\n  req_\w+ \|     at /);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 500);
  });

  test("a handler that never answers is logged as 499, and a failure after that on its own", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const printed = await leave((cr) => {
      t.mock.timers.tick(ABORT_ANSWER_WAIT_MS);
      cr.ko("failed", { source: "test", error: new Error("very late") });
    });
    assert.match(printed.out.join(), /^ WARN 499 GET  \/slow .* \| client_aborted \| req_/);
    // (Node also writes its mock-timer warning to stderr)
    const errors = printed.err.filter((entry) => entry.startsWith("ERROR"));
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^ERROR test \| Error: very late/);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 499);
  });
});

// ── Through the real app (a fake DB; nothing leaves the machine) ──

describe("request lines through the app", () => {
  const ORIGIN = "https://budget.awense.com";
  const records: RequestLogRecord[] = [];
  let server: http.Server;
  let base = "";
  let closeUpgrades: () => void = () => {};
  const previousError = new Error("socket closed");

  before(async () => {
    mock.method(requestLogStore, "append", async (record: RequestLogRecord) => void records.push(record));
    const db = {
      async raw() {
        logger.warn("FakeDb", "about to fail");
        throw Object.assign(new Exceptions.ExternalRequest("Database"), { cause: previousError });
      },
    } as unknown as KnexSqlUtilities;
    const app = createApp({ db, cameraService: {} as CameraService, allowedOrigins: [ORIGIN] });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeUpgrades = registerUpgradeRoutes(server, {
      "/ws": (req, socket) => rejectUpgrade(req, socket, HttpStatus.UNAUTHORIZED),
    });
  });

  after(async () => {
    closeUpgrades();
    mock.restoreAll();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** One request, and what it printed and stored. */
  async function send(path: string, init: RequestInit = {}) {
    records.length = 0;
    let res!: Response;
    const printed = await capture(async () => {
      res = await fetch(`${base}${path}`, { headers: { "User-Agent": "t", "X-Real-IP": "5.6.7.8" }, ...init });
      await res.arrayBuffer();
      await new Promise((resolve) => setImmediate(resolve));
    });
    return { res, printed, lines: [...printed.out, ...printed.err], records: [...records] };
  }

  const jsonPost = (body: string, extra: Record<string, string> = {}): RequestInit => ({
    method: "POST",
    headers: { "User-Agent": "t", "Content-Type": "application/json", "X-Real-IP": "5.6.7.8", ...extra },
    body,
  });

  test("a CORS refusal is logged, kept and labelled with where it came from", async () => {
    const {
      res,
      lines,
      records: kept,
    } = await send("/wedding/rsvp", jsonPost("{}", { Origin: "https://evil.example" }));
    assert.equal(res.status, 403);
    assert.equal(lines.length, 1);
    assert.match(
      lines[0],
      /^ WARN 403 POST \/wedding\/rsvp \[evil\.example\] \d+ms 5\.6\.7\.8 \| forbidden_access: Origin not allowed \| req_/,
    );
    assert.equal(kept[0].source, "evil.example");
  });

  test("an unreadable body is logged with what was wrong, never the body", async () => {
    const {
      res,
      lines,
      records: kept,
    } = await send("/auth/login", jsonPost('{"password":"hunter2', { Origin: ORIGIN }));
    assert.equal(res.status, 400);
    assert.match(
      lines[0],
      /^ WARN 400 POST \/auth\/login \[budget\] .* \| entity\.parse\.failed: Invalid request body\./,
    );
    assert.doesNotMatch(lines.join(), /hunter2/);
    assert.equal(kept[0].errorCode, "entity.parse.failed");
    assert.equal(res.headers.get("access-control-expose-headers"), "X-Request-Id");
  });

  test("an unknown path is printed but not kept", async () => {
    const { res, lines, records: kept } = await send("/wp-login.php");
    assert.equal(res.status, 404);
    assert.match(lines[0], /^ WARN 404 GET  \/wp-login\.php \[direct\]/);
    assert.deepEqual(kept, []);
  });

  test("an unknown path is never kept, when CORS refuses it either", async () => {
    for (const method of ["GET", "OPTIONS"]) {
      const { res, records: kept } = await send("/wp-login.php", {
        method,
        headers: { Origin: "https://evil.example", "User-Agent": "t" },
      });
      assert.equal(res.status, 403, method);
      assert.deepEqual(kept, [], method);
    }
  });

  test("nor when the rate limit does; a known path that hits it is kept", async () => {
    // its own address: the limiter is shared by the whole test file
    const headers = { "User-Agent": "t", "X-Real-IP": "9.9.9.9" };
    await capture(async () => {
      for (let i = 0; i < 100; i += 1) await (await fetch(`${base}/nope`, { headers })).arrayBuffer();
    });
    const unknown = await send("/nope", { headers });
    assert.equal(unknown.res.status, 429);
    assert.deepEqual(unknown.records, []);
    const known = await send("/connectivity", { headers });
    assert.equal(known.res.status, 429);
    assert.equal(known.records.length, 1);
  });

  // body-parser and ErrorHandler answer on the dead socket before it closes, and no `finish` follows
  test("a client that leaves mid-upload is logged once", async () => {
    const json = "application/json";
    const cases: [name: string, type: string, headers: Record<string, string>, sent: string][] = [
      ["a declared length", json, { "Content-Length": "100" }, '{"username":"'],
      ["chunked", json, { "Transfer-Encoding": "chunked" }, '{"username":"'],
      ["a form", "application/x-www-form-urlencoded", { "Content-Length": "100" }, "username="],
      ["no body at all", json, { "Content-Length": "100" }, ""],
    ];
    for (const [name, type, headers, sent] of cases) {
      records.length = 0;
      const printed = await capture(async () => {
        const arrived = new Promise((resolve) => server.once("request", resolve));
        const req = http.request(`${base}/auth/login`, {
          method: "POST",
          agent: false,
          headers: { "User-Agent": "t", "X-Real-IP": "7.7.7.7", "Content-Type": type, ...headers },
        });
        req.on("error", () => {});
        req.flushHeaders();
        if (sent) req.write(sent);
        await arrived;
        await sleep(30); // the body parser is now waiting for the rest
        req.destroy();
        await sleep(100);
      });
      const lines = [...printed.out, ...printed.err];
      assert.equal(lines.length, 1, `${name}: ${lines.join("\n")}`);
      assert.match(lines[0], /^ WARN 400 POST \/auth\/login .* \| client_aborted: request\.aborted/, name);
      assert.equal(records.length, 1, name);
      assert.deepEqual([records[0].status, records[0].errorCode], [400, "request.aborted"], name);
    }
  });

  // `finish` and `close` both fire for these
  test("a request that is answered is logged exactly once, after its connection closes too", async () => {
    const headers = { "User-Agent": "t", "X-Real-IP": "7.7.7.8", Connection: "close" };
    for (const [method, path, body] of [
      ["GET", "/nope"],
      ["HEAD", "/nope"],
      ["POST", "/auth/login", "{"],
    ]) {
      const printed = await capture(async () => {
        const res = await fetch(`${base}${path}`, {
          method,
          body,
          headers: { ...headers, "Content-Type": "application/json" },
        });
        await res.arrayBuffer();
        await sleep(50);
      });
      const lines = [...printed.out, ...printed.err];
      assert.equal(lines.length, 1, `${method} ${path}: ${lines.join("\n")}`);
      assert.doesNotMatch(lines[0], /client_aborted/);
    }
  });

  test("a successful preflight leaves nothing", async () => {
    const { res, lines, records: kept } = await send("/auth/login", { method: "OPTIONS", headers: { Origin: ORIGIN } });
    assert.equal(res.status, 204);
    assert.deepEqual([lines, kept], [[], []]);
  });

  test("a typed 5xx: the stack and causes follow the line under its ref, and never reach the client", async () => {
    records.length = 0;
    let res!: Response;
    let body = "";
    const printed = await capture(async () => {
      res = await fetch(`${base}/connectivity`, { headers: { "User-Agent": "t" } });
      body = await res.text();
      await new Promise((resolve) => setImmediate(resolve));
    });
    assert.ok(res.status >= 500, String(res.status));
    assert.doesNotMatch(body, /socket closed|\bat /);
    const ref = res.headers.get("x-request-id")!;
    // a line logged while serving carries the same ref
    assert.ok(printed.out.includes(` WARN FakeDb | about to fail | ${ref}`), printed.out.join());
    const entry = printed.err.join("\n").split("\n");
    assert.match(entry[0], /^ERROR 502 GET  \/connectivity \[health\] .* \| external_request_exception: /);
    assert.ok(entry[0].endsWith(`| ${ref}`), entry[0]);
    assert.ok(
      entry.some((line) => line === `  ${ref} | Caused by: Error: socket closed`),
      entry.join("\n"),
    );
    for (const line of entry.filter((line) => !line.startsWith("ERROR"))) {
      assert.ok(line.startsWith(`  ${ref} | `), line);
    }
  });

  test("a refused WebSocket upgrade is logged and kept; an unknown socket path only printed", async () => {
    const upgrade = async (path: string) => {
      records.length = 0;
      const printed = await capture(async () => {
        await new Promise<void>((resolve) => {
          const req = http.request(`${base}${path}`, { headers: { Connection: "Upgrade", Upgrade: "websocket" } });
          req.on("response", (res) => (res.resume(), resolve()));
          req.on("error", () => resolve());
          req.end();
        });
        await new Promise((resolve) => setImmediate(resolve));
      });
      return { line: printed.out[0], kept: [...records] };
    };

    const refused = await upgrade("/ws?token=hush");
    assert.match(refused.line, /^ WARN 401 GET  \/ws \[direct\] 0ms \S+ \| upgrade_refused: Unauthorized \| req_/);
    assert.equal(refused.kept[0].status, 401);

    const unknown = await upgrade("/nope");
    assert.match(unknown.line, /^ WARN 404 GET  \/nope /);
    assert.deepEqual(unknown.kept, []);
  });
});
