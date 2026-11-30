import { describe, test, before, beforeEach, after, mock } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express, { RequestHandler } from "express";
import createContactController from "./Contact.controller.js";
import { AnalyticsSystemService } from "../analytics/AnalyticsSystem.service.js";
import { LoggingUtilities } from "../utils/logging/LoggingUtilities.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { stripPersonalDataFromLog } from "../pdca/PdcaEnquiry.middleware.js";
import { CONTACT_EMAIL_MAX_LENGTH } from "./Contact.validator.js";
import assert from "node:assert/strict";
import { ContactService, isSpam, renderContactMessage } from "./Contact.service.js";
import { CONTACT_MESSAGE_MAX_LENGTH, validateContactBody } from "./Contact.validator.js";
import { loggablePayload } from "../pdca/PdcaEnquiry.middleware.js";
import { clearTelegramLogSubscriptionCaches } from "../utils/logging/TelegramLogSubscriptionService.js";
import { Exceptions } from "../exceptions/AppExceptions.js";

// Tests load no env file; pin the token so a value exported in the shell can't trigger a real send.
process.env.AWENSE_CDN_TELEGRAM_BOT_TOKEN = "";

type FetchArgs = { url: string; body: { chat_id: number; text: string; parse_mode: string } };
const outbound: FetchArgs[] = [];
let failChats = new Set<number>();
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  // Only Telegram is faked; the HTTP tests below call their local server for real.
  if (!String(input).startsWith("https://api.telegram.org/")) return realFetch(input, init);
  const body = JSON.parse(String(init?.body));
  outbound.push({ url: String(input), body });
  return new Response("{}", { status: failChats.has(body.chat_id) ? 500 : 200 });
}) as typeof fetch;

after(() => {
  globalThis.fetch = realFetch;
  process.env.AWENSE_CDN_TELEGRAM_BOT_TOKEN = "";
});

beforeEach(() => {
  outbound.length = 0;
  failChats = new Set();
  clearTelegramLogSubscriptionCaches();
  process.env.AWENSE_CDN_TELEGRAM_BOT_TOKEN = "test-token";
});

const valid = { email: "visitor@example.com", message: "Hello\nthere", website: "" };
const chatsDb = (...chatIds: number[]) =>
  ({ raw: async () => chatIds.map((id) => ({ telegram_user_id: id, telegram_chat_id: id })) }) as never;

const rejectsField = (body: Record<string, unknown>, field: string) =>
  assert.throws(
    () => validateContactBody(body),
    (err: InstanceType<typeof Exceptions.InvalidRequest>) => err.fieldName === field,
    field,
  );

test("accepts a valid message; trims email and message; honeypot defaults to empty", () => {
  assert.deepEqual(validateContactBody({ email: " visitor@example.com ", message: " Hi " }), {
    email: "visitor@example.com",
    message: "Hi",
    website: "",
  });
});

test("requires a well-formed email and a message within the cap", () => {
  rejectsField({ ...valid, email: "" }, "email");
  rejectsField({ ...valid, email: "nope" }, "email");
  rejectsField({ ...valid, email: "a@b.c".padStart(255, "x") }, "email");
  rejectsField({ ...valid, message: " " }, "message");
  rejectsField({ ...valid, message: "x".repeat(CONTACT_MESSAGE_MAX_LENGTH + 1) }, "message");
  rejectsField({ ...valid, website: 5 }, "website");
  rejectsField({ ...valid, website: "😀".repeat(201) }, "website");
});

test("honeypot marks spam", () => {
  assert.equal(isSpam(validateContactBody({ ...valid, website: "http://spam" })), true);
  assert.equal(isSpam(validateContactBody({ ...valid, website: "   " })), false);
});

test("the Telegram text escapes the visitor's input", () => {
  const text = renderContactMessage(
    validateContactBody({ email: "a<b>@example.com", message: "<script>x</script> & co" }),
    new Date(0),
  );
  assert.ok(!text.includes("<script>"));
  assert.ok(text.includes("&lt;script&gt;x&lt;/script&gt; &amp; co"));
  assert.ok(text.includes("<code>a&lt;b&gt;@example.com</code>"));
});

test("submit relays to every subscribed chat", async () => {
  await new ContactService(chatsDb(11, 22)).submit(validateContactBody(valid));
  assert.deepEqual(
    outbound.map((o) => o.body.chat_id),
    [11, 22],
  );
  assert.equal(outbound[0].url, "https://api.telegram.org/bottest-token/sendMessage");
  assert.equal(outbound[0].body.parse_mode, "HTML");
  assert.match(outbound[0].body.text, /visitor@example\.com/);
});

test("honeypot submissions send nothing", async () => {
  await new ContactService(chatsDb(11)).submit(validateContactBody({ ...valid, website: "bot" }));
  assert.equal(outbound.length, 0);
});

test("missing bot token or no subscribed chat → 500 unknown, nothing sent", async () => {
  const isUnknown = (e: { code: string }) => e.code === "unknown";
  process.env.AWENSE_CDN_TELEGRAM_BOT_TOKEN = "";
  await assert.rejects(new ContactService(chatsDb(11)).submit(validateContactBody(valid)), isUnknown);
  process.env.AWENSE_CDN_TELEGRAM_BOT_TOKEN = "test-token";
  await assert.rejects(new ContactService(chatsDb()).submit(validateContactBody(valid)), isUnknown);
  assert.equal(outbound.length, 0);
});

test("delivered if any chat succeeds; 502 only when every send fails", async () => {
  failChats = new Set([11]);
  await assert.doesNotReject(new ContactService(chatsDb(11, 22)).submit(validateContactBody(valid)));
  failChats = new Set([11, 22]);
  clearTelegramLogSubscriptionCaches();
  await assert.rejects(
    new ContactService(chatsDb(11, 22)).submit(validateContactBody(valid)),
    (e: { code: string }) => e.code === "external_request_exception",
  );
});

test("the request log keeps field lengths only", () => {
  assert.deepEqual(loggablePayload(valid), { email: "[19 chars]", message: "[11 chars]", website: "[0 chars]" });
});

test("boundaries: email of exactly 254 and message of exactly 2000 code points are accepted", () => {
  const email = `${"x".repeat(CONTACT_EMAIL_MAX_LENGTH - "@example.com".length)}@example.com`;
  assert.equal(email.length, CONTACT_EMAIL_MAX_LENGTH);
  assert.equal(validateContactBody({ ...valid, email }).email, email);
  assert.equal(validateContactBody({ ...valid, message: "x".repeat(CONTACT_MESSAGE_MAX_LENGTH) }).message.length, 2000);
  // The cap counts code points, not UTF-16 units: 2000 emoji pass, 2001 do not.
  const emoji = "😀";
  assert.doesNotThrow(() => validateContactBody({ ...valid, message: emoji.repeat(CONTACT_MESSAGE_MAX_LENGTH) }));
  rejectsField({ ...valid, message: emoji.repeat(CONTACT_MESSAGE_MAX_LENGTH + 1) }, "message");
});

test("rejects missing or non-string email/message and emails with spaces", () => {
  rejectsField({ message: "Hi" }, "email");
  rejectsField({ ...valid, email: 42 }, "email");
  rejectsField({ ...valid, email: "a b@example.com" }, "email");
  rejectsField({ ...valid, email: "a@example" }, "email");
  rejectsField({ email: "visitor@example.com" }, "message");
  rejectsField({ ...valid, message: ["hi"] }, "message");
  // null honeypot is treated like an absent one
  assert.equal(validateContactBody({ ...valid, website: null }).website, "");
});

test("the Telegram text shows the receive time in Singapore time", () => {
  const at = new Date(Date.UTC(2026, 10, 30, 16, 5, 0)); // 2026-12-01 00:05 SGT
  const text = renderContactMessage(validateContactBody(valid), at);
  assert.match(text, /1\/12\/2026, 12:05:00\s?am \(Singapore\)/i);
  assert.ok(text.endsWith("Hello\nthere"));
});

describe("HTTP POST /contact/message", () => {
  const ORIGIN = "https://awense.example";
  let server: Server;
  let base: string;
  let lastLogContext: { payload?: unknown } | undefined;
  let systemRows: Record<string, unknown>[] = [];
  let chatIds: number[] = [];
  let ipCounter = 0;
  const nextIp = () => `203.0.113.${++ipCounter}`;

  const fndomRow = (allowed: string[], status: string = RecordStatus.ACTIVE) => ({
    system_key: "fndom",
    display_name: "fndom",
    breakpoints: "[]",
    allowed_origins: JSON.stringify(allowed),
    record_status: status,
  });

  const fakeDb = {
    async find() {
      return systemRows;
    },
    async raw() {
      return chatIds.map((id) => ({ telegram_user_id: id, telegram_chat_id: id }));
    },
  } as never;

  before(async () => {
    mock.method(LoggingUtilities.service, "error", () => {});
    mock.method(LoggingUtilities.service, "warn", () => {});
    const app = express();
    app.use(express.json());
    const fakeLogContext: RequestHandler = (req, _res, next) => {
      req.logContext = {
        requestId: "test",
        startTime: 0,
        method: req.method,
        path: req.path,
        ip: "",
        events: [],
        payload: req.body,
      } as never;
      lastLogContext = req.logContext as never;
      next();
    };
    app.use("/contact", fakeLogContext, stripPersonalDataFromLog, createContactController(fakeDb));
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/contact/message`;
  });

  after(async () => {
    mock.restoreAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    AnalyticsSystemService.invalidate();
    systemRows = [fndomRow([ORIGIN])];
    chatIds = [11];
    lastLogContext = undefined;
  });

  // `origin: undefined` means "send no Origin header", so no destructuring default for it.
  const post = async (body: unknown, opts: { origin?: string; ip?: string } = {}) => {
    const origin = "origin" in opts ? opts.origin : ORIGIN;
    const ip = opts.ip ?? nextIp();
    const headers: Record<string, string> = { "Content-Type": "application/json", "X-Real-IP": ip };
    if (origin) headers.Origin = origin;
    const res = await fetch(base, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as any };
  };

  test("allowed Origin + valid body → 200 { message: 'Received' } and one Telegram send", async () => {
    const { status, json } = await post(valid);
    assert.equal(status, 200);
    assert.deepEqual(json.data, { message: "Received" });
    assert.equal(outbound.length, 1);
    assert.equal(outbound[0].body.chat_id, 11);
    assert.match(outbound[0].body.text, /Hello\nthere/);
  });

  test("the request log holds field lengths only, never the email or message", async () => {
    await post(valid);
    assert.deepEqual(lastLogContext?.payload, { email: "[19 chars]", message: "[11 chars]", website: "[0 chars]" });
    assert.ok(!JSON.stringify(lastLogContext).includes("visitor@example.com"));
  });

  test("honeypot → the same 200 body as a real message, nothing sent", async () => {
    const { status, json } = await post({ ...valid, website: "http://spam" });
    assert.equal(status, 200);
    assert.deepEqual(json.data, { message: "Received" });
    assert.equal(outbound.length, 0);
  });

  test("missing or foreign Origin → 403 forbidden_access, nothing sent", async () => {
    for (const origin of [undefined, "https://evil.example"]) {
      const { status, json } = await post(valid, { origin });
      assert.equal(status, 403, String(origin));
      assert.equal(json.data.code, "forbidden_access");
    }
    assert.equal(outbound.length, 0);
  });

  test("fndom system unknown or disabled → 403, nothing sent", async () => {
    systemRows = [];
    assert.equal((await post(valid)).status, 403);
    AnalyticsSystemService.invalidate();
    systemRows = [fndomRow([ORIGIN], RecordStatus.DELETED)];
    assert.equal((await post(valid)).status, 403);
    assert.equal(outbound.length, 0);
  });

  test("Origin is checked before the body: a foreign Origin with a bad body → 403, not 400", async () => {
    const { status } = await post({ email: "nope" }, { origin: "https://evil.example" });
    assert.equal(status, 403);
  });

  test("invalid body → 400 invalid_request_<field>, nothing sent", async () => {
    const bad = await post({ ...valid, email: "nope" });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.data.code, "invalid_request_email");
    const long = await post({ ...valid, message: "x".repeat(CONTACT_MESSAGE_MAX_LENGTH + 1) });
    assert.equal(long.status, 400);
    assert.equal(long.json.data.code, "invalid_request_message");
    assert.equal(outbound.length, 0);
  });

  test("no subscribed chat → 500 unknown; every send failing → 502", async () => {
    chatIds = [];
    const none = await post(valid);
    assert.equal(none.status, 500);
    assert.equal(none.json.data.code, "unknown");

    clearTelegramLogSubscriptionCaches();
    chatIds = [11];
    failChats = new Set([11]);
    const failed = await post(valid);
    assert.equal(failed.status, 502);
    assert.equal(failed.json.data.code, "external_request_exception");
  });

  test("contactLimiter: the 4th request from one IP within the window → 429, other IPs unaffected", async () => {
    const ip = "198.18.0.1";
    for (let i = 0; i < 3; i++) assert.equal((await post(valid, { ip })).status, 200, `request ${i + 1}`);
    const limited = await post(valid, { ip });
    assert.equal(limited.status, 429);
    assert.equal(limited.json.message, "Too many messages. Please try again in 15 minutes.");
    assert.equal(outbound.length, 3);
    assert.equal((await post(valid, { ip: "198.18.0.2" })).status, 200);
  });
});
