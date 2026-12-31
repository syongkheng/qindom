import { after, before, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { colourEnabled, createLogRef, logger, LogLevel, runWithLogRef } from "./Logger.js";
import { describeError } from "./ErrorDetail.js";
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
    assert.deepEqual(printed.out, ["INFO  server | started", "WARN  Mailer | slow"]);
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
    assert.deepEqual(printed.out, [`WARN  Mailer | slow | ${ref}`]);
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

  test("a request entry is written as given, its detail lines prefixed with the ref", async () => {
    const printed = await capture(() => logger.request(LogLevel.ERROR, "500 GET  /x", "req_1", "Error: a\n    at b"));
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
      /^WARN  403 POST \/wedding\/rsvp \[evil\.example\] \d+ms 5\.6\.7\.8 \| forbidden_access: Origin not allowed \| req_/,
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
      /^WARN  400 POST \/auth\/login \[budget\] .* \| entity\.parse\.failed: Invalid request body\./,
    );
    assert.doesNotMatch(lines.join(), /hunter2/);
    assert.equal(kept[0].errorCode, "entity.parse.failed");
    assert.equal(res.headers.get("access-control-expose-headers"), "X-Request-Id");
  });

  test("an unknown path is printed but not kept", async () => {
    const { res, lines, records: kept } = await send("/wp-login.php");
    assert.equal(res.status, 404);
    assert.match(lines[0], /^WARN  404 GET  \/wp-login\.php \[direct\]/);
    assert.deepEqual(kept, []);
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
    assert.ok(printed.out.includes(`WARN  FakeDb | about to fail | ${ref}`), printed.out.join());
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
    assert.match(refused.line, /^WARN  401 GET  \/ws \[direct\] 0ms \S+ \| upgrade_refused: Unauthorized \| req_/);
    assert.equal(refused.kept[0].status, 401);

    const unknown = await upgrade("/nope");
    assert.match(unknown.line, /^WARN  404 GET  \/nope /);
    assert.deepEqual(unknown.kept, []);
  });
});
