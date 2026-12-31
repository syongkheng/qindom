import { after, before, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import cookieParser from "cookie-parser";
import tokenFilterDb from "../config/db/mysql.js";
import { MandatoryTokenFilter } from "../middlewares/TokenFilter.js";
import { domainLimiter } from "../middlewares/RateLimiter.js";
import { signToken } from "../token/Token.service.js";
import { logger } from "../utils/logging/Logger.js";
import { signStepUpToken } from "../auth/AdminStepUp.js";
import createDomainController from "./Domain.controller.js";
import { CNAME_TARGET, DnsRecord } from "./Domain.providers.js";
import { DomainService } from "./Domain.service.js";
import { validateDomainName } from "./Domain.validator.js";

// The real controller, service and token filter on a throwaway server. Vercel and Cloudflare are an
// in-memory fake handed to the service: nothing leaves the machine.

const VERCEL_TOKEN = "vercel-secret-token";
const CLOUDFLARE_TOKEN = "cloudflare-secret-token";
const ENV = ["VERCEL_TOKEN", "CLOUDFLARE_DNS_TOKEN", "VERCEL_PROJECT", "VERCEL_TEAM_SLUG", "JWT_SECRET"] as const;

let vercel: { name: string; verified: boolean }[] = [];
let dns: DnsRecord[] = [];
let calls: { method: string; url: string; body?: any }[] = [];
/** Requests to make fail, matched against `METHOD url`. */
let failing: RegExp[] = [];
let failure: "status" | "throw" = "status";
let conflict = false;
let verified = true;
/** Cloudflare's delete answer has no `success`. */
let deleteAnswer: (id?: string) => Response;

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const success = (result: unknown) => answer(200, { success: true, result, result_info: { total_pages: 1 } });

const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(String(input));
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method, url: url.toString(), body });
  assert.ok(init.signal, "every provider call has a timeout");
  const auth = (init.headers as Record<string, string>).Authorization;
  assert.equal(auth, `Bearer ${url.host === "api.vercel.com" ? VERCEL_TOKEN : CLOUDFLARE_TOKEN}`);

  if (failing.some((pattern) => pattern.test(`${method} ${url}`))) {
    // the message a bad header value produces: it must not reach a log or a client
    if (failure === "throw") throw new TypeError(`Bearer ${VERCEL_TOKEN} is an invalid header value`);
    return answer(403, { success: false, error: { code: "forbidden", message: auth }, errors: [{ code: 9109 }] });
  }

  if (url.host === "api.vercel.com") {
    if (method === "GET") return answer(200, { domains: vercel, pagination: { next: null } });
    if (method === "POST") {
      if (conflict) return answer(409, { error: { code: "domain_already_in_use" } });
      vercel.push({ name: body.name, verified });
      return answer(200, vercel.at(-1));
    }
    const name = decodeURIComponent(url.pathname.split("/").at(-1)!);
    const known = vercel.some((d) => d.name === name);
    vercel = vercel.filter((d) => d.name !== name);
    return answer(known ? 200 : 404, {});
  }

  if (url.pathname.endsWith("/zones")) return success([{ id: "zone1" }]);
  if (method === "GET") {
    const name = url.searchParams.get("name.exact");
    return success(dns.filter((r) => !name || r.name === name));
  }
  if (method === "POST") {
    dns.push({ id: `rec${calls.length}`, ...body });
    return success(dns.at(-1));
  }
  const id = url.pathname.split("/").at(-1);
  dns = dns.filter((r) => r.id !== id);
  return deleteAnswer(id);
}) as typeof fetch;

const record = (name: string, over: Partial<DnsRecord> = {}): DnsRecord => ({
  id: `id-${name}-${over.type ?? "CNAME"}`,
  type: "CNAME",
  name: `${name}.awense.com`,
  content: CNAME_TARGET,
  proxied: false,
  ...over,
});
const writes = () => calls.filter((c) => c.method !== "GET");

const users = [
  {
    id: 1,
    external_id: "bossExt1",
    username: "boss",
    system: "fnd",
    roles: '["SYSTEM_R5"]',
    username_system: "boss_fnd",
    token: "",
  },
  {
    id: 2,
    external_id: "plebExt1",
    username: "pleb",
    system: "fnd",
    roles: "[]",
    username_system: "pleb_fnd",
    token: "",
  },
];
const tokens: Record<string, string> = {};
const logs: string[] = [];
const previous = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
let server: Server;
let base: string;

before(async () => {
  process.env.JWT_SECRET = "test-secret";
  for (const user of users) {
    // the JWT claims OWNER for both: the roles that count are the DB row's
    user.token = signToken({ ...user, id: user.external_id, roles: ["SYSTEM_R5"], lastLoggedInDt: 0 });
    tokens[user.username] = user.token;
  }
  mock.method(tokenFilterDb, "findOne", async (_table: string, where: Record<string, unknown>) =>
    users.find((u) => u.username_system === where.username_system),
  );
  for (const level of ["info", "warn", "error"] as const) {
    mock.method(logger, level, (_tag: string, message: string) => logs.push(message));
  }
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/domains", MandatoryTokenFilter, createDomainController(new DomainService(fakeFetch)));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/domains`;
});

after(async () => {
  mock.restoreAll();
  for (const key of ENV) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  process.env.VERCEL_TOKEN = VERCEL_TOKEN;
  process.env.CLOUDFLARE_DNS_TOKEN = CLOUDFLARE_TOKEN;
  delete process.env.VERCEL_PROJECT;
  delete process.env.VERCEL_TEAM_SLUG;
  vercel = [];
  dns = [];
  calls = [];
  failing = [];
  failure = "status";
  conflict = false;
  verified = true;
  deleteAnswer = (id) => answer(200, { result: { id } });
  logs.length = 0;
});

let limited = false;

async function request(method: "GET" | "POST", path = "", body?: unknown, user: string | null = "boss") {
  // the limiter is shared by every test; only its own test lets the count build up
  if (!limited) domainLimiter.resetKey("domain-user:1");
  const headers: Record<string, string> = {};
  if (method === "POST") Object.assign(headers, { "Content-Type": "application/json", "X-CSRF-Token": "csrf" });
  if (user) {
    headers.Cookie = `jwt_token=${tokens[user]}; csrf_token=csrf`;
    headers["X-Admin-Step-Up"] = signStepUpToken(users.find((u) => u.username === user)!.external_id, tokens[user]);
  }
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
  });
  const text = await res.text();
  for (const secret of [VERCEL_TOKEN, CLOUDFLARE_TOKEN]) {
    assert.ok(!text.includes(secret), "no token in a response");
    assert.ok(!logs.join("\n").includes(secret), "no token in a log");
  }
  return { status: res.status, data: JSON.parse(text).data, headers: res.headers };
}

describe("/domains", () => {
  test("OWNER only: no session → 401, others → 403, and no provider is called", async () => {
    const routes: ["GET" | "POST", string, unknown?][] = [
      ["GET", ""],
      ["POST", "", { name: "couple" }],
      ["POST", "/couple/delete"],
    ];
    for (const [method, path, body] of routes) {
      assert.equal((await request(method, path, body, null)).status, 401);
      assert.equal((await request(method, path, body, "pleb")).status, 403);
    }
    assert.equal(calls.length, 0);
  });

  test("without tokens the list says what to set, and changes fail without calling anyone", async () => {
    delete process.env.VERCEL_TOKEN;
    process.env.CLOUDFLARE_DNS_TOKEN = "  ";
    const list = await request("GET");
    assert.equal(list.status, 200);
    assert.equal(list.data.configured, false);
    assert.deepEqual(list.data.missing, ["VERCEL_TOKEN", "CLOUDFLARE_DNS_TOKEN"]);
    assert.equal((await request("POST", "", { name: "couple" })).status, 500);
    assert.equal(calls.length, 0);
  });

  test("lists both providers' view, locking the site's own names", async () => {
    vercel = [
      { name: "awense.com", verified: true },
      { name: "api.awense.com", verified: true },
      { name: "couple.awense.com", verified: false },
      { name: "fndom-fe.vercel.app", verified: true },
    ];
    dns = [
      record("api", { type: "A", content: "1.2.3.4" }),
      record("couple", { proxied: true }),
      record("orphan"),
      record("mail", { type: "MX", content: "mx.example.com" }),
    ];
    const list = await request("GET");
    assert.equal(list.headers.get("cache-control"), "no-store");
    assert.deepEqual(
      list.data.domains.map((d: any) => [d.name, d.locked, d.vercel, d.cloudflare]),
      [
        ["api", true, "verified", "other"],
        ["", true, "verified", "missing"],
        ["couple", false, "unverified", "proxied"],
        ["orphan", false, "missing", "ok"],
      ],
    );
    assert.equal(writes().length, 0);
  });

  test("one provider down still lists the other; both down → 502", async () => {
    vercel = [{ name: "couple.awense.com", verified: true }];
    failing = [/cloudflare/];
    const list = await request("GET");
    assert.equal(list.data.domains[0].cloudflare, "unknown");
    failing = [/./];
    assert.equal((await request("GET")).status, 502);
  });

  test("adds to Vercel, then an unproxied CNAME; repeating it changes nothing", async () => {
    process.env.VERCEL_TEAM_SLUG = "my-team";
    const added = await request("POST", "", { name: " Couple " });
    assert.deepEqual(added.data, {
      name: "couple",
      hostname: "couple.awense.com",
      vercel: "done",
      cloudflare: "done",
    });
    const [post, create] = writes();
    assert.equal(post.url, "https://api.vercel.com/v10/projects/fndom-fe/domains?slug=my-team");
    assert.deepEqual(create.body, {
      type: "CNAME",
      name: "couple.awense.com",
      content: CNAME_TARGET,
      proxied: false,
      ttl: 1,
    });
    assert.ok(logs.includes("User bossExt1 asked to add couple.awense.com: vercel=done cloudflare=done"));

    calls = [];
    assert.equal((await request("POST", "", { name: "couple" })).data.cloudflare, "done");
    assert.equal(writes().length, 0);
  });

  test("a partial add is reported, and adding again finishes it", async () => {
    failing = [/^POST .*cloudflare/];
    const first = await request("POST", "", { name: "couple" });
    assert.deepEqual([first.data.vercel, first.data.cloudflare], ["done", "failed"]);
    failing = [];
    const second = await request("POST", "", { name: "couple" });
    assert.deepEqual([second.data.vercel, second.data.cloudflare], ["done", "done"]);
    assert.equal(vercel.length, 1);
    assert.equal(dns.length, 1);
  });

  test("no DNS record is made unless Vercel holds the name", async () => {
    conflict = true;
    const taken = await request("POST", "", { name: "couple" });
    assert.deepEqual([taken.data.vercel, taken.data.cloudflare], ["conflict", "skipped"]);
    conflict = false;
    failure = "throw";
    failing = [/vercel/];
    const down = await request("POST", "", { name: "couple" });
    assert.deepEqual([down.data.vercel, down.data.cloudflare], ["failed", "skipped"]);
    assert.equal(dns.length, 0);
  });

  test("a name with another record is left alone on both sides", async () => {
    dns = [record("shop", { type: "A", content: "1.2.3.4" })];
    const res = await request("POST", "", { name: "shop" });
    assert.deepEqual([res.data.vercel, res.data.cloudflare], ["skipped", "conflict"]);
    assert.equal(writes().length, 0);
  });

  test("removes only CNAMEs to our target, then the Vercel domain; repeating it is fine", async () => {
    vercel = [{ name: "couple.awense.com", verified: true }];
    dns = [
      record("couple", { content: `${CNAME_TARGET.toUpperCase()}.` }),
      record("couple", { type: "TXT", content: CNAME_TARGET }),
      record("other"),
    ];
    const res = await request("POST", "/couple/delete");
    assert.deepEqual([res.data.vercel, res.data.cloudflare], ["done", "done"]);
    assert.deepEqual(
      dns.map((r) => r.id),
      ["id-couple-TXT", "id-other-CNAME"],
    );
    assert.equal(vercel.length, 0);

    dns = [];
    const again = await request("POST", "/couple/delete");
    assert.deepEqual([again.data.vercel, again.data.cloudflare], ["done", "done"]);
  });

  test("Vercel keeps the name while another address record remains", async () => {
    for (const other of [
      record("couple", { content: "cname.vercel-dns.com" }),
      record("couple", { type: "A", content: "1.2.3.4" }),
      record("couple", { type: "AAAA", content: "::1" }),
    ]) {
      vercel = [{ name: "couple.awense.com", verified: true }];
      dns = [other];
      calls = [];
      const res = await request("POST", "/couple/delete");
      assert.deepEqual([res.data.vercel, res.data.cloudflare], ["skipped", "kept"], other.type);
      assert.deepEqual(dns, [other]);
      assert.ok(calls.every((c) => !c.url.includes("vercel.com")));
      assert.equal(vercel.length, 1);
    }
  });

  test("a leftover TXT record doesn't stop a removal", async () => {
    vercel = [{ name: "couple.awense.com", verified: true }];
    dns = [record("couple"), record("couple", { type: "TXT", content: "hello" })];
    const res = await request("POST", "/couple/delete");
    assert.deepEqual([res.data.vercel, res.data.cloudflare], ["done", "done"]);
    assert.equal(vercel.length, 0);
  });

  test("a DNS delete fails only on a bad status or success: false", async () => {
    const cases: [() => Response, string][] = [
      [() => answer(200, { result: { id: "x" } }), "done"],
      [() => new Response(null, { status: 200 }), "done"],
      [() => answer(200, { success: false, errors: [{ code: 1 }] }), "failed"],
      [() => answer(400, { result: null }), "failed"],
    ];
    for (const [reply, expected] of cases) {
      vercel = [{ name: "couple.awense.com", verified: true }];
      dns = [record("couple")];
      deleteAnswer = reply;
      const res = await request("POST", "/couple/delete");
      assert.equal(res.data.cloudflare, expected);
      assert.equal(res.data.vercel, expected === "done" ? "done" : "skipped");
    }
  });

  test("an unverified domain is reported as such, and gets no DNS record until verified", async () => {
    verified = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await request("POST", "", { name: "couple" });
      assert.deepEqual([res.data.vercel, res.data.cloudflare], ["unverified", "skipped"]);
    }
    assert.equal(dns.length, 0);
    vercel[0]!.verified = true;
    const done = await request("POST", "", { name: "couple" });
    assert.deepEqual([done.data.vercel, done.data.cloudflare], ["done", "done"]);
  });

  test("Vercel keeps the name while our DNS record can't be removed", async () => {
    vercel = [{ name: "couple.awense.com", verified: true }];
    dns = [record("couple")];
    failing = [/^DELETE .*cloudflare/];
    const res = await request("POST", "/couple/delete");
    assert.deepEqual([res.data.vercel, res.data.cloudflare], ["skipped", "failed"]);
    assert.equal(vercel.length, 1);
    failing = [/^DELETE .*vercel/];
    const next = await request("POST", "/couple/delete");
    assert.deepEqual([next.data.vercel, next.data.cloudflare], ["failed", "done"]);
  });

  test("locked and malformed names are refused before any provider call", async () => {
    for (const name of ["www", "API", "wedding", "house", "budget", "admin", "mail", "_acme-challenge", "_dmarc"]) {
      assert.equal((await request("POST", "", { name })).status, 403, name);
      assert.equal((await request("POST", `/${name}/delete`)).status, 403, name);
    }
    for (const name of ["a.b", "awense.com", "@", "*", "-a", "a-", "a b", "xn--80ak6aa92e", "a".repeat(64), "\u212A"]) {
      assert.equal((await request("POST", "", { name })).status, 400, name);
    }
    for (const body of [{}, { name: "  " }, { name: 5 }]) {
      assert.equal((await request("POST", "", body)).status, 400);
    }
    assert.equal(calls.length, 0);
    assert.equal(validateDomainName("a".repeat(63)).length, 63);
  });

  test("each user has a request limit", async () => {
    limited = true;
    let status = 200;
    for (let i = 0; i <= 30 && status !== 429; i++) status = (await request("GET")).status;
    assert.equal(status, 429);
  });
});
