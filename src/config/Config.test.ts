import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import db from "./db/mysql.js";
import { DB_PORT, readDbConnection } from "./db/connection.js";
import { EventEmitter } from "node:events";
import { createCorsOptions, isOriginInList, parseAllowedOrigins, requireAllowedOrigins } from "./cors.js";
import { CRASH_GUARD_TAG, describeCrash, installCrashGuard } from "./crashGuard.js";
import {
  alertCrash,
  buildCrashAlertHtml,
  CRASH_ALERT_DEDUPE_WINDOW_MS,
  CRASH_ALERT_MAX_PER_WINDOW,
  CRASH_ALERT_MESSAGE_MAX_CHARS,
  CRASH_ALERT_STACK_MAX_CHARS,
  crashAlertsEnabled,
  createCrashAlerter,
  resetCrashAlerts,
  setupCrashAlerts,
  truncateText,
} from "./crashAlert.js";
import type KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { TELEGRAM_BOT_TOKEN_ENV } from "../utils/TelegramUtilities.js";
import { clearTelegramLogSubscriptionCaches } from "../utils/logging/TelegramLogSubscriptionService.js";
import { BaseException, ForbiddenAccessException } from "../exceptions/AppExceptions.js";

const SRC_DIR = fileURLToPath(new URL("..", import.meta.url));
const ROOT_DIR = join(SRC_DIR, "..");
const DB_ENV_KEYS = ["DB_URL", "DB_USER", "DB_PW", "DB_NAME"] as const;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [full] : [];
  });
}

/** Runs `fn` with the DB env vars replaced (undefined = unset), restoring them afterwards. */
async function withDbEnv(values: Partial<Record<(typeof DB_ENV_KEYS)[number], string>>, fn: () => unknown) {
  const saved = Object.fromEntries(DB_ENV_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of DB_ENV_KEYS) {
      if (values[key] === undefined) delete process.env[key];
      else process.env[key] = values[key];
    }
    await fn();
  } finally {
    for (const key of DB_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

describe("env loading", () => {
  test("only config/loadEnv.ts and migrate.ts (plus the root knexfile) load dotenv", () => {
    const loaders = sourceFiles(SRC_DIR)
      .filter((file) => /from "dotenv"/.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC_DIR, file))
      .sort();
    assert.deepEqual(loaders, ["config/loadEnv.ts", "migrate.ts"]);
    assert.match(readFileSync(join(ROOT_DIR, "knexfile.ts"), "utf8"), /dotenv\.config\(\);/);
  });

  test("loadEnv is the first import of index.ts and imported nowhere else", () => {
    const index = readFileSync(join(SRC_DIR, "index.ts"), "utf8");
    const firstImport = index.match(/^import .* from "(.+)";$/m);
    assert.equal(firstImport?.[1], "./config/loadEnv.js");
    const importers = sourceFiles(SRC_DIR)
      .filter((file) => readFileSync(file, "utf8").includes("loadEnv.js"))
      .map((file) => relative(SRC_DIR, file));
    assert.deepEqual(importers, ["index.ts"]);
  });

  test("loadEnv: .env in prd, .env.dev otherwise, override + quiet", () => {
    const source = readFileSync(join(SRC_DIR, "config/loadEnv.ts"), "utf8");
    assert.match(source, /IS_PRD \? "\.env" : "\.env\.dev"/);
    assert.match(source, /override: true, quiet: true/);
  });

  test("migrate.ts and knexfile.ts keep targeting .env (plain dotenv.config(), no path, no override)", () => {
    for (const file of [join(SRC_DIR, "migrate.ts"), join(ROOT_DIR, "knexfile.ts")]) {
      const code = readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => !/^\s*(\/\*\*?|\*|\/\/)/.test(line)) // drop comment lines
        .join("\n");
      assert.match(code, /^dotenv\.config\(\);$/m, file);
      assert.doesNotMatch(code, /\.env\.dev|override|loadEnv/, file);
    }
  });
});

describe("readDbConnection", () => {
  test("maps the DB_* variables, fixed port", async () => {
    await withDbEnv({ DB_URL: "db.test", DB_USER: "u", DB_PW: "p", DB_NAME: "n" }, () => {
      assert.deepEqual(readDbConnection(), { host: "db.test", user: "u", password: "p", database: "n", port: DB_PORT });
    });
    assert.equal(DB_PORT, 3306);
  });

  test("reads on call, not at import", async () => {
    await withDbEnv({ DB_URL: "first" }, () => assert.equal(readDbConnection().host, "first"));
    await withDbEnv({ DB_URL: "second" }, () => assert.equal(readDbConnection().host, "second"));
  });

  test("missing or blank DB_URL throws instead of defaulting to localhost", async () => {
    await withDbEnv({}, () => assert.throws(() => readDbConnection(), /DB_URL is not set/));
    await withDbEnv({ DB_URL: "" }, () => assert.throws(() => readDbConnection(), /DB_URL is not set/));
  });

  test("the app's db never connects without DB_URL (tests load no env file)", async () => {
    await withDbEnv({}, async () => {
      await assert.rejects(db.raw("SELECT 1"), (err: Error) => {
        assert.match(String((err as { cause?: unknown }).cause ?? err.message), /DB_URL is not set/);
        return true;
      });
    });
  });
});

describe("CORS", () => {
  test("parseAllowedOrigins: comma list, trimmed, blanks dropped, unset → []", () => {
    assert.deepEqual(parseAllowedOrigins(" https://a.example , https://b.example,,"), [
      "https://a.example",
      "https://b.example",
    ]);
    assert.deepEqual(parseAllowedOrigins(undefined), []);
    assert.deepEqual(parseAllowedOrigins(""), []);
  });

  function decide(allowed: string[], origin: string | undefined) {
    const { origin: check } = createCorsOptions(allowed);
    assert.equal(typeof check, "function");
    let result: { err: Error | null; allow?: unknown } | undefined;
    (check as (o: string | undefined, cb: (err: Error | null, allow?: unknown) => void) => void)(
      origin,
      (err, allow) => {
        result = { err, allow };
      },
    );
    assert.ok(result, "callback not called synchronously");
    return result;
  }

  test("no Origin and listed origins pass; exact match only", () => {
    assert.deepEqual(decide(["https://a.example"], undefined), { err: null, allow: true });
    assert.deepEqual(decide(["https://a.example"], "https://a.example"), { err: null, allow: true });
    assert.ok(decide(["https://a.example"], "https://a.example.evil")?.err);
    assert.ok(decide(["https://a.example"], "http://a.example")?.err);
  });

  test("a foreign origin is a registry ForbiddenAccess (403)", () => {
    const { err } = decide([], "https://evil.example")!;
    assert.ok(err instanceof BaseException);
    assert.ok(err instanceof ForbiddenAccessException);
    assert.equal(err.httpStatus, 403);
    assert.equal(err.clientMessage, "Origin not allowed");
  });

  test("credentials on, 204 preflight, methods GET/POST/OPTIONS only (G1: no DELETE)", () => {
    const options = createCorsOptions([]);
    assert.equal(options.credentials, true);
    assert.equal(options.optionsSuccessStatus, 204);
    assert.equal(options.methods, "GET,POST,OPTIONS");
  });

  test("requireAllowedOrigins: boot fails on unset/empty/blank ALLOWED_ORIGINS (G4), else the parsed list", () => {
    for (const raw of [undefined, "", "   ", " , ,"]) {
      assert.throws(() => requireAllowedOrigins(raw), /ALLOWED_ORIGINS is not set/, String(raw));
    }
    assert.deepEqual(requireAllowedOrigins(" https://a.example ,"), ["https://a.example"]);
  });

  test("index.ts checks ALLOWED_ORIGINS at boot with requireAllowedOrigins", () => {
    const index = readFileSync(join(SRC_DIR, "index.ts"), "utf8");
    assert.match(index, /requireAllowedOrigins\(process\.env\.ALLOWED_ORIGINS\)/);
    assert.doesNotMatch(index, /parseAllowedOrigins/);
  });
});

describe("crashGuard (C2)", () => {
  function setup() {
    const target = new EventEmitter();
    const logged: { tag: string; message: string }[] = [];
    installCrashGuard(
      target,
      (tag, message) => logged.push({ tag, message }),
      () => undefined,
    );
    return { target, logged };
  }

  test("an uncaught exception is logged with its tag, message and stack; nothing exits", (t) => {
    const exit = t.mock.method(process, "exit", () => undefined as never);
    const { target, logged } = setup();
    const error = new Error("stream blew up");
    target.emit("uncaughtException", error);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].tag, CRASH_GUARD_TAG);
    assert.match(logged[0].message, /^\[uncaughtException\] process kept running: stream blew up\n/);
    assert.ok(logged[0].message.includes(error.stack!));
    assert.equal(exit.mock.callCount(), 0);
  });

  test("an unhandled rejection is logged (non-Error reasons too); nothing exits", (t) => {
    const exit = t.mock.method(process, "exit", () => undefined as never);
    const { target, logged } = setup();
    target.emit("unhandledRejection", new Error("forgotten promise"));
    target.emit("unhandledRejection", "plain reason");
    assert.match(logged[0].message, /^\[unhandledRejection\] process kept running: forgotten promise\n/);
    assert.equal(logged[1].message, "[unhandledRejection] process kept running: plain reason");
    assert.equal(exit.mock.callCount(), 0);
  });

  test("describeCrash: message + stack for errors, String() otherwise", () => {
    const error = new Error("x");
    assert.equal(describeCrash(error), `x\n${error.stack}`);
    assert.equal(describeCrash(42), "42");
  });

  test("index.ts installs the guard; boot failures still exit 1", () => {
    const index = readFileSync(join(SRC_DIR, "index.ts"), "utf8");
    assert.match(index, /^installCrashGuard\(\);$/m);
    assert.match(index, /^\s+setupCrashAlerts\(db\);$/m, "crash alerts are registered once the DB is up");
    assert.match(index, /startServer\(\)\.catch\([\s\S]*process\.exit\(1\)/);
  });
});

/** Lets the fire-and-forget `.catch` of a rejected send run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Runs `fn` with the bot token set (or unset), restoring it afterwards. */
async function withBotToken(token: string | undefined, fn: () => unknown) {
  const previous = process.env[TELEGRAM_BOT_TOKEN_ENV];
  if (token === undefined) delete process.env[TELEGRAM_BOT_TOKEN_ENV];
  else process.env[TELEGRAM_BOT_TOKEN_ENV] = token;
  try {
    await fn();
  } finally {
    if (previous === undefined) delete process.env[TELEGRAM_BOT_TOKEN_ENV];
    else process.env[TELEGRAM_BOT_TOKEN_ENV] = previous;
  }
}

describe("crash alerts (X1)", () => {
  function alerter(options: { enabled?: boolean; send?: (html: string) => Promise<void> } = {}) {
    const sent: string[] = [];
    const warned: string[] = [];
    let clock = 1_000_000;
    const alert = createCrashAlerter({
      isEnabled: () => options.enabled ?? true,
      send:
        options.send ??
        (async (html) => {
          sent.push(html);
        }),
      warn: (_tag, message) => warned.push(message),
      now: () => clock,
    });
    return { alert, sent, warned, advance: (ms: number) => (clock += ms) };
  }

  test("the guard sends one alert with the event type, message and stack, after the PM2 line", () => {
    const target = new EventEmitter();
    const order: string[] = [];
    const { alert, sent } = alerter();
    installCrashGuard(
      target,
      () => order.push("log"),
      (type, error) => {
        order.push("alert");
        alert(type, error);
      },
    );
    const error = new Error("stream blew up");
    target.emit("uncaughtException", error);
    assert.deepEqual(order, ["log", "alert"]);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /<code>uncaughtException<\/code>/);
    assert.match(sent[0], /Message: <code>stream blew up<\/code>/);
    assert.match(sent[0], /<pre>Error: stream blew up\n {4}at /);

    target.emit("unhandledRejection", "plain reason");
    assert.equal(sent.length, 2);
    assert.match(sent[1], /<code>unhandledRejection<\/code>/);
    assert.doesNotMatch(sent[1], /<pre>/, "no stack for a non-Error reason");
  });

  test("a failed send (rejection or synchronous throw) is swallowed and logged as a warning", async () => {
    const rejecting = alerter({ send: () => Promise.reject(new Error("telegram down")) });
    assert.doesNotThrow(() => rejecting.alert("uncaughtException", new Error("boom")));
    await settle();
    assert.deepEqual(rejecting.warned, ["Crash alert not sent: telegram down"]);

    const throwing = alerter({
      send: () => {
        throw new Error("sync failure");
      },
    });
    assert.doesNotThrow(() => throwing.alert("uncaughtException", new Error("boom")));
    assert.deepEqual(throwing.warned, ["Crash alert failed: sync failure"]);
  });

  test("a failing send never reaches the guard again: no unhandled rejection, no second alert", async () => {
    const target = new EventEmitter();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let sends = 0;
      const { alert } = alerter({
        send: () => {
          sends++;
          return Promise.reject(new Error("telegram down"));
        },
      });
      installCrashGuard(target, () => undefined, alert);
      target.emit("uncaughtException", new Error("boom"));
      await settle();
      assert.equal(sends, 1);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a throwing logger or alert can't make the guard throw (that would end the process)", () => {
    const target = new EventEmitter();
    let alerted = 0;
    installCrashGuard(
      target,
      () => {
        throw new Error("logger broke");
      },
      () => {
        alerted++;
        throw new Error("alert broke");
      },
    );
    assert.doesNotThrow(() => target.emit("uncaughtException", new Error("boom")));
    assert.equal(alerted, 1, "the alert still runs when the logger throws");
  });

  test("re-entry while alerting (a send that crashes synchronously into the guard) sends once", () => {
    let alert: (type: "uncaughtException", error: unknown) => void = () => undefined;
    let sends = 0;
    ({ alert } = alerter({
      send: async () => {
        sends++;
        alert("uncaughtException", new Error("from inside the send"));
      },
    }));
    alert("uncaughtException", new Error("boom"));
    assert.equal(sends, 1);
  });

  test("dedupe: the same type + message once per window; another message or type still goes out", () => {
    const { alert, sent, advance } = alerter();
    alert("uncaughtException", new Error("loop"));
    alert("uncaughtException", new Error("loop"));
    advance(CRASH_ALERT_DEDUPE_WINDOW_MS - 1);
    alert("uncaughtException", new Error("loop"));
    assert.equal(sent.length, 1);
    alert("unhandledRejection", new Error("loop"));
    alert("uncaughtException", new Error("other"));
    assert.equal(sent.length, 3);
    advance(1);
    alert("uncaughtException", new Error("loop"));
    assert.equal(sent.length, 4, "sent again once the window has passed");
  });

  test("cap: at most CRASH_ALERT_MAX_PER_WINDOW alerts per window, even with varying messages", () => {
    const { alert, sent, advance } = alerter();
    for (let i = 0; i < CRASH_ALERT_MAX_PER_WINDOW + 5; i++) alert("uncaughtException", new Error(`id ${i}`));
    assert.equal(sent.length, CRASH_ALERT_MAX_PER_WINDOW);
    advance(CRASH_ALERT_DEDUPE_WINDOW_MS);
    alert("uncaughtException", new Error("after the window"));
    assert.equal(sent.length, CRASH_ALERT_MAX_PER_WINDOW + 1);
  });

  test("disabled (dev, or no bot token): nothing is sent", () => {
    const { alert, sent } = alerter({ enabled: false });
    alert("uncaughtException", new Error("boom"));
    assert.deepEqual(sent, []);
  });

  test("crashAlertsEnabled: only prd with a bot token (blank = unset)", async () => {
    await withBotToken("123:abc", () => {
      assert.equal(crashAlertsEnabled(true), true);
      assert.equal(crashAlertsEnabled(false), false);
    });
    await withBotToken("", () => assert.equal(crashAlertsEnabled(true), false));
    await withBotToken(undefined, () => assert.equal(crashAlertsEnabled(true), false));
  });

  test("alert HTML: escaped, emails masked, message and stack truncated", () => {
    // Filler is "~": long runs of letters/digits would be redacted as a base64 blob
    const error = new Error(`<b>bad</b> & "x" for alice@example.com ${"~".repeat(CRASH_ALERT_MESSAGE_MAX_CHARS)}`);
    error.stack = `Error: top\n${"~".repeat(CRASH_ALERT_STACK_MAX_CHARS * 2)}`;
    const html = buildCrashAlertHtml("uncaughtException", error, "prd");
    assert.match(html, /Env: <code>prd<\/code>/);
    assert.match(html, /&lt;b&gt;bad&lt;\/b&gt; &amp; "x"/);
    assert.doesNotMatch(html, /alice@example\.com/);
    const stack = html.slice(html.indexOf("<pre>") + "<pre>".length, html.indexOf("</pre>"));
    assert.equal(Array.from(stack).length, CRASH_ALERT_STACK_MAX_CHARS + 1, "cut + truncation mark");
    assert.ok(stack.endsWith("…"));
  });

  test("truncateText counts code points and leaves short text alone", () => {
    assert.equal(truncateText("abc", 3), "abc");
    assert.equal(truncateText("😀😀😀", 2), "😀😀…");
  });

  describe("setupCrashAlerts → subscribed chats via sendTelegramHtml (fetch stubbed)", () => {
    const fakeDb = {
      raw: async () => [
        { telegram_user_id: 1, telegram_chat_id: 111 },
        { telegram_user_id: 2, telegram_chat_id: 222 },
      ],
    } as unknown as KnexSqlUtilities;

    async function run(isPrd: boolean, token: string | undefined, fetchImpl: typeof fetch) {
      const chatIds: number[] = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        chatIds.push(JSON.parse(String(init?.body)).chat_id);
        return fetchImpl(input, init);
      }) as typeof fetch;
      clearTelegramLogSubscriptionCaches();
      try {
        await withBotToken(token, async () => {
          setupCrashAlerts(fakeDb, { isPrd });
          alertCrash("uncaughtException", new Error(`setup test ${isPrd} ${token}`));
          await settle();
          await settle();
        });
      } finally {
        globalThis.fetch = realFetch;
        resetCrashAlerts();
        clearTelegramLogSubscriptionCaches();
      }
      return chatIds;
    }

    const ok = (async () => new Response("{}", { status: 200 })) as typeof fetch;

    test("prd + token: every subscribed chat gets the alert", async () => {
      assert.deepEqual(await run(true, "123:abc", ok), [111, 222]);
    });

    test("dev, or no token: no send", async () => {
      assert.deepEqual(await run(false, "123:abc", ok), []);
      assert.deepEqual(await run(true, undefined, ok), []);
    });

    test("Telegram answering 500 is swallowed", async () => {
      const failing = (async () => new Response("{}", { status: 500 })) as typeof fetch;
      assert.deepEqual(await run(true, "123:abc", failing), [111, 222]);
    });

    test("before setup (boot, DB not up yet) alertCrash is a no-op", () => {
      resetCrashAlerts();
      assert.doesNotThrow(() => alertCrash("uncaughtException", new Error("early")));
    });
  });
});

describe("crash alerts (X1): edge cases", () => {
  function alerter(isEnabled: () => boolean = () => true, warn?: (tag: string, message: string) => void) {
    const sent: string[] = [];
    const warned: string[] = [];
    let clock = 5_000_000;
    let failNext = false;
    const alert = createCrashAlerter({
      isEnabled,
      send: async (html) => {
        if (failNext) {
          failNext = false;
          throw new Error("telegram down");
        }
        sent.push(html);
      },
      warn: warn ?? ((_tag, message) => warned.push(message)),
      now: () => clock,
    });
    return { alert, sent, warned, advance: (ms: number) => (clock += ms), rejectOnce: () => (failNext = true) };
  }

  test("a throwing isEnabled is swallowed and logged; the next alert still goes out", () => {
    let throwOnce = true;
    const { alert, sent, warned } = alerter(() => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("env read broke");
      }
      return true;
    });
    assert.doesNotThrow(() => alert("uncaughtException", new Error("boom")));
    assert.deepEqual(warned, ["Crash alert failed: env read broke"]);
    alert("uncaughtException", new Error("boom"));
    assert.equal(sent.length, 1, "the re-entry flag is reset after a failure");
  });

  test("alerts skipped while disabled don't count towards dedupe or the cap", () => {
    let enabled = false;
    const { alert, sent } = alerter(() => enabled);
    for (let i = 0; i < CRASH_ALERT_MAX_PER_WINDOW + 2; i++) alert("uncaughtException", new Error("loop"));
    assert.equal(sent.length, 0);
    enabled = true;
    alert("uncaughtException", new Error("loop"));
    assert.equal(sent.length, 1);
  });

  test("deduplicated repeats don't use up the per-window cap", () => {
    const { alert, sent } = alerter();
    for (let i = 0; i < CRASH_ALERT_MAX_PER_WINDOW * 3; i++) alert("uncaughtException", new Error("same"));
    assert.equal(sent.length, 1);
    for (let i = 1; i < CRASH_ALERT_MAX_PER_WINDOW; i++) alert("uncaughtException", new Error(`distinct ${i}`));
    assert.equal(sent.length, CRASH_ALERT_MAX_PER_WINDOW);
    alert("uncaughtException", new Error("one too many"));
    assert.equal(sent.length, CRASH_ALERT_MAX_PER_WINDOW);
  });

  test("a message dropped by the cap is not marked as sent: it goes out once the window has passed", () => {
    const { alert, sent, advance } = alerter();
    for (let i = 0; i < CRASH_ALERT_MAX_PER_WINDOW; i++) alert("uncaughtException", new Error(`id ${i}`));
    alert("uncaughtException", new Error("capped"));
    assert.equal(sent.length, CRASH_ALERT_MAX_PER_WINDOW);
    advance(CRASH_ALERT_DEDUPE_WINDOW_MS);
    alert("uncaughtException", new Error("capped"));
    assert.equal(sent.length, CRASH_ALERT_MAX_PER_WINDOW + 1);
    assert.match(sent.at(-1)!, /Message: <code>capped<\/code>/);
  });

  test("a rejected send with a throwing warn logger still produces no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { alert, rejectOnce } = alerter(
        () => true,
        () => {
          throw new Error("logger broke");
        },
      );
      rejectOnce();
      assert.doesNotThrow(() => alert("unhandledRejection", new Error("boom")));
      await settle();
      await settle();
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("alert HTML redacts secrets by field name, like the PM2 lines", () => {
    const html = buildCrashAlertHtml(
      "unhandledRejection",
      new Error('bad body {"password":"hunter2","token":"tok-123","email":"bob@example.com"}'),
      "prd",
    );
    assert.doesNotMatch(html, /hunter2/);
    assert.doesNotMatch(html, /tok-123/);
    assert.doesNotMatch(html, /bob@example\.com/);
    assert.match(html, /\[Redacted\]/);
  });

  test("alert HTML: an Error without a stack and a non-Error reason have no <pre> block", () => {
    const noStack = new Error("no stack here");
    noStack.stack = undefined;
    const html = buildCrashAlertHtml("uncaughtException", noStack, "prd");
    assert.match(html, /Message: <code>no stack here<\/code>/);
    assert.doesNotMatch(html, /<pre>/);

    const fromObject = buildCrashAlertHtml("unhandledRejection", { toString: () => "<obj>" }, "prd");
    assert.match(fromObject, /Message: <code>&lt;obj&gt;<\/code>/);
    assert.doesNotMatch(fromObject, /<pre>/);
  });

  test("message at exactly the limit is not truncated; one over is", () => {
    const exact = buildCrashAlertHtml("uncaughtException", "~".repeat(CRASH_ALERT_MESSAGE_MAX_CHARS), "prd");
    assert.ok(exact.includes(`<code>${"~".repeat(CRASH_ALERT_MESSAGE_MAX_CHARS)}</code>`));
    const over = buildCrashAlertHtml("uncaughtException", "~".repeat(CRASH_ALERT_MESSAGE_MAX_CHARS + 1), "prd");
    assert.ok(over.includes(`<code>${"~".repeat(CRASH_ALERT_MESSAGE_MAX_CHARS)}…</code>`));
  });

  test("installCrashGuard's default alert is alertCrash (no-op before setupCrashAlerts)", () => {
    resetCrashAlerts();
    const target = new EventEmitter();
    const logged: string[] = [];
    installCrashGuard(target, (_tag, message) => logged.push(message));
    assert.doesNotThrow(() => target.emit("uncaughtException", new Error("early boot")));
    assert.equal(logged.length, 1);
  });
});

describe("isOriginInList (wildcard origins)", () => {
  const list = ["https://app.example.com", "https://*.example.com", "http://*.localhost:5173"];

  test("exact entries match exactly", () => {
    assert.equal(isOriginInList("https://app.example.com", ["https://app.example.com"]), true);
    assert.equal(isOriginInList("https://other.example.com", ["https://app.example.com"]), false);
  });

  test("a wildcard matches exactly one DNS label with the same scheme and port", () => {
    assert.equal(isOriginInList("https://amy-and-ben.example.com", list), true);
    assert.equal(isOriginInList("http://amy.localhost:5173", list), true);
    assert.equal(isOriginInList("http://amy.localhost:3000", list), false);
    assert.equal(isOriginInList("http://amy.example.com", list), false);
  });

  test("a wildcard rejects the bare host, nested labels and look-alike hosts", () => {
    assert.equal(isOriginInList("https://example.com", ["https://*.example.com"]), false);
    assert.equal(isOriginInList("https://a.b.example.com", ["https://*.example.com"]), false);
    assert.equal(isOriginInList("https://evilexample.com", ["https://*.example.com"]), false);
    assert.equal(isOriginInList("https://example.com.evil.com", ["https://*.example.com"]), false);
    assert.equal(isOriginInList("https://.example.com", ["https://*.example.com"]), false);
    assert.equal(isOriginInList("https://-a.example.com", ["https://*.example.com"]), false);
  });
});
