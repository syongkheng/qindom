import { after, before, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import jwt from "jsonwebtoken";
import { createHmac } from "node:crypto";
import { createApp } from "../app.js";
import type KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import type { CameraService } from "../camera/Camera.service.js";
import tokenFilterDb from "../config/db/mysql.js";
import { signToken } from "../token/Token.service.js";
import { MailerUtilities, MailOptions } from "../utils/MailerUtilities.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { logger } from "../utils/logging/Logger.js";
import { requestLogStore } from "../utils/logging/RequestLogStore.js";
import { signStepUpToken, STEP_UP_TTL_MS } from "./AdminStepUp.js";
import { AdminStepUpService, STEP_UP_CODE_TTL_MS, STEP_UP_COOLDOWN_MS } from "./AdminStepUp.service.js";
import { Roles } from "./Permission.js";

// The real app over a fake user table: what needs the step-up token, and how one is earned.

const SYSTEM = "fnd";
const ORIGIN = "https://admin.example";

interface User {
  id: number;
  external_id: string;
  username: string;
  email: string | null;
  roles: string;
  system: string;
  token: string;
  record_status: string;
}

const users: User[] = [];
function addUser(username: string, roles: string[], email: string | null = `${username}@example.com`): User {
  const user = {
    id: users.length + 1,
    external_id: `stepUp${String(users.length + 1).padStart(2, "0")}`,
    username,
    email,
    roles: JSON.stringify(roles),
    system: SYSTEM,
    token: "",
    record_status: "A",
  };
  users.push(user);
  return user;
}
function signIn(user: User): string {
  user.token = signToken({
    id: user.external_id,
    username: user.username,
    system: SYSTEM,
    roles: [],
    lastLoggedInDt: 0,
  });
  return user.token;
}

/** Every read the step-up routes, and the one allowed request below, need. */
const fakeDb = {
  async findOne(_table: string, where: { id: number }) {
    return users.find((u) => u.id === where.id);
  },
  async find() {
    return [];
  },
} as unknown as KnexSqlUtilities;

const sent: MailOptions[] = [];
let failMail = false;
const logs: string[] = [];
let server: Server;
let base: string;
let ip = 0;
const previousSecret = process.env.JWT_SECRET;

const mailedCode = () => /(\d{6})<\/h2>/.exec(sent.at(-1)!.html!)![1];
const wrongCode = (code: string) => (code === "000000" ? "000001" : "000000");

before(async () => {
  process.env.JWT_SECRET = "test-secret";
  mock.method(MailerUtilities, "sendMail", async (options: MailOptions) => {
    if (failMail) throw new Error("smtp down");
    sent.push(options);
  });
  mock.method(tokenFilterDb, "findOne", async (_table: string, where: { username_system: string }) =>
    users.find((u) => `${u.username}_${u.system}` === where.username_system),
  );
  mock.method(requestLogStore, "append", async () => {});
  mock.method(logger, "request", () => {});
  for (const level of ["info", "warn", "error"] as const) {
    mock.method(logger, level, (_tag: string, message: string) => logs.push(message));
  }
  const app = createApp({ db: fakeDb, cameraService: {} as CameraService, allowedOrigins: [ORIGIN] }, { isPrd: true });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  mock.restoreAll();
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  sent.length = 0;
  logs.length = 0;
  failMail = false;
});

interface Options {
  session?: string;
  stepUp?: string;
  body?: unknown;
}

async function call(method: "GET" | "POST", path: string, { session, stepUp, body }: Options = {}) {
  const headers: Record<string, string> = { "User-Agent": "step-up-test", "X-Real-IP": `10.1.0.${ip++ % 250}` };
  if (method === "POST") headers["Content-Type"] = "application/json";
  if (session) Object.assign(headers, { Cookie: `jwt_token=${session}; csrf_token=c`, "X-CSRF-Token": "c" });
  if (stepUp) headers["X-Admin-Step-Up"] = stepUp;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
  });
  const json = (await res.json()) as { status: string; data: any };
  return { status: res.status, data: json.data, headers: res.headers };
}

const PROTECTED: ["GET" | "POST", string, unknown?][] = [
  ["GET", "/auth/admin/users"],
  ["POST", "/auth/admin/users/1/roles", { roles: [] }],
  ["GET", "/auth/admin/request-logs"],
  ["GET", "/auth/admin/request-logs/summary"],
  ["GET", "/analytics/systems"],
  ["GET", "/analytics/systems/fndom/summary"],
  ["POST", "/analytics/admin/systems/fndom/read-key"],
  ["GET", "/analytics/admin/systems"],
  ["POST", "/analytics/admin/systems", {}],
  ["GET", "/img/admin/list"],
  ["POST", "/img/admin/add", { telegramUserId: 1 }],
  ["POST", "/img/admin/remove", { telegramUserId: 1 }],
  ["POST", "/img/admin/receives-alerts", { telegramUserId: 1, receivesAlerts: true }],
  ["GET", "/domains"],
  ["POST", "/domains", { name: "couple" }],
  ["POST", "/domains/couple/delete"],
  ["GET", "/debug/status/200"],
];

describe("OWNER routes need the step-up token", () => {
  let owner: User;
  let session: string;

  before(() => {
    owner = addUser("boss", [Roles.OWNER]);
    session = signIn(owner);
  });

  test("without it every one answers 403 admin_step_up_required", async () => {
    for (const [method, path, body] of PROTECTED) {
      const res = await call(method, path, { session, body });
      assert.equal(res.status, 403, path);
      assert.equal(res.data.code, "admin_step_up_required", path);
    }
  });

  test("a token for another user or session, an expired one, or one signed with JWT_SECRET is refused", async () => {
    const claims = { id: owner.external_id, sid: sha256Hex(session) };
    const refused = {
      "other user": signStepUpToken("another1", session),
      "a numeric id": jwt.sign(
        { id: owner.id, sid: sha256Hex(session) },
        createHmac("sha256", process.env.JWT_SECRET!).update("admin-step-up").digest(),
      ),
      "other session": signStepUpToken(owner.external_id, "an-older-session"),
      expired: jwt.sign({ ...claims, iat: Math.floor((Date.now() - STEP_UP_TTL_MS) / 1000) - 60 }, "test-secret"),
      "session key": jwt.sign(claims, "test-secret", { expiresIn: 60 }),
      "session token": session,
    };
    for (const [name, stepUp] of Object.entries(refused)) {
      const res = await call("GET", "/auth/admin/users", { session, stepUp });
      assert.equal(res.data.code, "admin_step_up_required", name);
    }
  });

  test("it lasts 12 hours", async (t) => {
    const stepUp = signStepUpToken(owner.external_id, session);
    const issued = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now: issued + STEP_UP_TTL_MS - 5_000 });
    assert.equal((await call("GET", "/auth/admin/users", { session, stepUp })).status, 200);
    t.mock.timers.setTime(issued + STEP_UP_TTL_MS + 5_000);
    const late = await call("GET", "/auth/admin/users", { session, stepUp });
    assert.equal(late.data.code, "admin_step_up_required");
  });

  test("anyone else keeps their old answers, with or without one", async () => {
    const plain = addUser("pleb", []);
    const theirs = signIn(plain);
    const systems = await call("GET", "/analytics/systems", { session: theirs });
    assert.deepEqual([systems.status, systems.data], [200, []]);
    const res = await call("GET", "/auth/admin/users", {
      session: theirs,
      stepUp: signStepUpToken(plain.external_id, theirs),
    });
    assert.equal(res.data.code, "forbidden_access");
    assert.equal((await call("GET", "/auth/admin/users")).status, 401);
    for (const path of ["/auth/admin/step-up/request", "/auth/admin/step-up/verify"]) {
      assert.equal((await call("POST", path, { body: { code: "123456" } })).status, 401, path);
      const refused = await call("POST", path, { session: theirs, body: { code: "123456" } });
      assert.equal(refused.data.code, "forbidden_access", path);
    }
    assert.equal(sent.length, 0);
  });

  test("the session check stays open to the OWNER without one", async () => {
    assert.equal((await call("POST", "/auth/verification", { session })).status, 200);
  });

  test("no controller checks the OWNER role on its own", () => {
    const allowed = ["auth/AdminStepUp.ts", "auth/AuthAdmin.controller.ts"];
    const src = new URL("../", import.meta.url);
    const found = (readdirSync(src, { recursive: true }) as string[]).filter(
      (file) =>
        file.endsWith(".ts") &&
        !file.endsWith(".test.ts") &&
        /requireRole\(req, Roles\.OWNER\)/.test(readFileSync(new URL(file, src), "utf8")),
    );
    assert.deepEqual(found.sort(), allowed);
    const admin = readFileSync(new URL("auth/AuthAdmin.controller.ts", src), "utf8");
    assert.equal(admin.match(/requireRole\(req, Roles\.OWNER\)/g)?.length, 2, "only the two step-up routes");
  });
});

describe("POST /auth/admin/step-up/*", () => {
  const request = (session: string) => call("POST", "/auth/admin/step-up/request", { session });
  const verify = (session: string, code: string) =>
    call("POST", "/auth/admin/step-up/verify", { session, body: { code } });

  test("emailed code → token that opens the admin routes; the code works once and is never logged", async () => {
    const user = addUser("flow", [Roles.OWNER]);
    const session = signIn(user);
    const asked = await request(session);
    assert.deepEqual([asked.status, asked.data], [200, { sent: true, resendInSeconds: 60 }]);
    assert.equal(sent[0].subject, "Awense Admin code");
    assert.equal(sent[0].to, user.email);
    const code = mailedCode();

    const soon = await request(session);
    assert.deepEqual([soon.status, soon.data.code], [429, "step_up_cooldown"]);
    const wrong = await verify(session, wrongCode(code));
    assert.deepEqual([wrong.status, wrong.data.code], [400, "invalid_step_up_code"]);

    const right = await verify(session, code);
    assert.equal(right.status, 200);
    assert.equal(right.headers.get("cache-control"), "no-store");
    assert.ok(right.data.expiresAt - Date.now() <= STEP_UP_TTL_MS);
    assert.equal((await call("GET", "/auth/admin/users", { session, stepUp: right.data.token })).status, 200);

    assert.equal((await verify(session, code)).data.code, "code_expired");
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(!logs.join("\n").includes(code));
    assert.ok(!logs.join("\n").includes(right.data.token));
  });

  test("a failed send or no email address: a clear error, no code, no cooldown, no quota used", async () => {
    const session = signIn(addUser("nomail", [Roles.OWNER]));
    failMail = true;
    for (let i = 0; i < 5; i++) {
      const res = await request(session);
      assert.deepEqual([res.status, res.data.code], [502, "step_up_send_failed"]);
    }
    assert.equal((await verify(session, "123456")).data.code, "code_expired");
    failMail = false;
    assert.equal((await request(session)).status, 200);

    const bare = signIn(addUser("noaddress", [Roles.OWNER], null));
    for (let i = 0; i < 2; i++) assert.equal((await request(bare)).data.code, "step_up_no_email");
  });

  test("a bad body → 400; ten failures in 15 minutes → 429", async () => {
    const session = signIn(addUser("guesser", [Roles.OWNER]));
    for (let i = 0; i < 10; i++) {
      assert.equal((await verify(session, "12a")).data.code, "invalid_request_code");
    }
    const res = await verify(session, "123456");
    assert.deepEqual([res.status, res.data.code], [429, "too_many_requests"]);
  });

  test("a used code resets the count and the cooldown, so reloading never locks the OWNER out", async () => {
    const session = signIn(addUser("reloader", [Roles.OWNER]));
    for (let i = 0; i < 5; i++) {
      assert.equal((await request(session)).status, 200, `code ${i + 1}`);
      assert.equal((await verify(session, mailedCode())).status, 200, `use ${i + 1}`);
    }
  });

  test("three unused codes in 15 minutes per user", async (t) => {
    const session = signIn(addUser("keen", [Roles.OWNER]));
    const start = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now: start });
    for (let i = 0; i < 3; i++) {
      t.mock.timers.setTime(start + i * STEP_UP_COOLDOWN_MS);
      assert.equal((await request(session)).status, 200);
    }
    t.mock.timers.setTime(start + 3 * STEP_UP_COOLDOWN_MS);
    assert.equal((await request(session)).data.code, "too_many_requests");
    assert.equal(sent.length, 3);
  });
});

describe("AdminStepUpService", () => {
  let now = 1_000_000;
  const make = (devBypass = false) =>
    new AdminStepUpService(fakeDb, { devBypass, generateCode: () => "424242", now: () => now });
  const failsWith = (code: string) => (err: unknown) => (err as { code: string }).code === code;
  let user: { id: number; externalId: string };

  before(() => {
    const { id, external_id } = addUser("unit", [Roles.OWNER]);
    user = { id, externalId: external_id };
  });

  test("a code expires after 10 minutes and belongs to the session that asked", async () => {
    const service = make();
    await service.requestCode(user, "session-a");
    assert.throws(() => service.verifyCode(user, "session-b", "424242"), failsWith("code_expired"));
    now += STEP_UP_CODE_TTL_MS + 1;
    assert.throws(() => service.verifyCode(user, "session-a", "424242"), failsWith("code_expired"));
  });

  test("a resend that fails to mail leaves the earlier code working, with no cooldown", async () => {
    let next = "111222";
    const service = new AdminStepUpService(fakeDb, { devBypass: false, generateCode: () => next, now: () => now });
    await service.requestCode(user, "s");
    now += STEP_UP_COOLDOWN_MS;
    next = "333444";
    failMail = true;
    for (let i = 0; i < 2; i++) {
      await assert.rejects(service.requestCode(user, "s"), failsWith("step_up_send_failed"));
    }
    assert.throws(() => service.verifyCode(user, "s", "333444"), failsWith("invalid_step_up_code"));
    assert.equal(typeof service.verifyCode(user, "s", "111222").token, "string");
  });

  test("five wrong tries kill the code; a new one can be asked for after the cooldown", async () => {
    const service = make();
    await service.requestCode(user, "s");
    for (let i = 0; i < 4; i++) {
      assert.throws(() => service.verifyCode(user, "s", "000000"), failsWith("invalid_step_up_code"));
    }
    for (const code of ["000000", "424242"]) {
      assert.throws(() => service.verifyCode(user, "s", code), failsWith("max_verify_attempts"));
    }
    now += STEP_UP_COOLDOWN_MS;
    await service.requestCode(user, "s");
    assert.equal(typeof service.verifyCode(user, "s", "424242").token, "string");
  });

  test("111111 works only with the dev bypass, which sends nothing", async () => {
    const dev = make(true);
    await dev.requestCode(user, "s");
    assert.equal(sent.length, 0);
    assert.equal(typeof dev.verifyCode(user, "s", "111111").token, "string");

    const prd = make();
    await prd.requestCode(user, "s");
    assert.throws(() => prd.verifyCode(user, "s", "111111"), failsWith("invalid_step_up_code"));
  });
});
