import { describe, test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "./app.js";
import type KnexSqlUtilities from "./utils/KnexSqlUtilities.js";
import type { CameraService } from "./camera/Camera.service.js";
import { TelegramLogSubscriptionService } from "./utils/logging/TelegramLogSubscriptionService.js";
import { logger } from "./utils/logging/Logger.js";
import { trace } from "./utils/logging/Trace.js";

// The real app (route table, CORS, headers, 404, ErrorHandler) over a fake DB. Nothing leaves the
// machine: request-log flushes and Telegram target lookups are stubbed, the DB only answers SELECT 1.

const ALLOWED = "https://app.example";
const FOREIGN = "https://evil.example";
const UA = { "User-Agent": "app-test" };

const fakeDb = {
  async raw() {
    return [];
  },
} as unknown as KnexSqlUtilities;

async function listen(isPrd: boolean): Promise<{ server: Server; base: string }> {
  const app = createApp({ db: fakeDb, cameraService: {} as CameraService, allowedOrigins: [ALLOWED] }, { isPrd });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

let dev: { server: Server; base: string };
let prd: { server: Server; base: string };

before(async () => {
  mock.method(trace, "flush", () => {});
  mock.method(TelegramLogSubscriptionService.prototype, "listSubscribedChatIdsCached", async () => []);
  mock.method(logger, "error", () => {});
  dev = await listen(false);
  prd = await listen(true);
});

after(async () => {
  mock.restoreAll();
  await Promise.all([close(dev.server), close(prd.server)]);
});

describe("route table + 404", () => {
  test("GET /connectivity → 200 with data.status 'ok' (deploy.sh health check)", async () => {
    const res = await fetch(`${dev.base}/connectivity`, { headers: UA });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { data: { status: string; database: string } };
    assert.equal(json.data.status, "ok");
    assert.equal(json.data.database, "up");
  });

  test("unknown path → registry NotFound body (G2)", async () => {
    const res = await fetch(`${dev.base}/nope`);
    assert.equal(res.status, 404);
    const json = (await res.json()) as { code: number; status: string; data: Record<string, unknown> };
    assert.equal(json.code, 404);
    assert.equal(json.status, "EntityNotFoundException");
    assert.equal(json.data.code, "entity_not_found");
    assert.equal(json.data.message, "Route not found");
    assert.equal(typeof json.data.timestamp, "number");
  });

  test("unknown path under a mounted prefix → the same registry 404 (through the request log)", async () => {
    const res = await fetch(`${dev.base}/connectivity/nope`, { headers: UA });
    assert.equal(res.status, 404);
    const json = (await res.json()) as { status: string; data: { code: string; message: string } };
    assert.equal(json.status, "EntityNotFoundException");
    assert.deepEqual([json.data.code, json.data.message], ["entity_not_found", "Route not found"]);
  });

  test("legacy POST /analytics (Y2) and POST /analytics/heartbeat (removed 2026-12-02) → 404", async () => {
    const legacy = await fetch(`${dev.base}/analytics`, {
      method: "POST",
      headers: { ...UA, "Content-Type": "application/json" },
      body: JSON.stringify({ event: "x", sessionId: "s", system: "fndom" }),
    });
    assert.equal(legacy.status, 404);
    assert.equal(((await legacy.json()) as { data: { code: string } }).data.code, "entity_not_found");
    const heartbeat = await fetch(`${dev.base}/analytics/heartbeat`, {
      method: "POST",
      headers: { ...UA, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(heartbeat.status, 404);
  });

  test("/debug is open in dev and needs a login in prd", async () => {
    const open = await fetch(`${dev.base}/debug/status/201`, { headers: UA });
    assert.equal(open.status, 201);
    assert.deepEqual(((await open.json()) as { data: unknown }).data, { simulated: 201 });

    const locked = await fetch(`${prd.base}/debug/status/201`, { headers: UA });
    assert.equal(locked.status, 401);
    assert.equal(((await locked.json()) as { status: string }).status, "token_invalid");
  });

  test("auth presets still apply (e.g. /budget without a cookie → 401 token_invalid)", async () => {
    const res = await fetch(`${dev.base}/budget`, { headers: UA });
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as { status: string }).status, "token_invalid");
  });

  test("JSON bodies over 5 MB → 413", async () => {
    const res = await fetch(`${dev.base}/connectivity`, {
      method: "POST",
      headers: { ...UA, "Content-Type": "application/json" },
      body: JSON.stringify({ blob: "x".repeat(5 * 1024 * 1024 + 1) }),
    });
    assert.equal(res.status, 413);
  });
});

describe("security headers", () => {
  test("dev: nosniff, DENY, no-referrer, no HSTS, no x-powered-by", async () => {
    const res = await fetch(`${dev.base}/nope`);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("strict-transport-security"), null);
    assert.equal(res.headers.get("x-powered-by"), null);
  });

  test("no framework fingerprint: no Express weak ETag on JSON responses", async () => {
    const res = await fetch(`${dev.base}/connectivity`);
    assert.equal(res.headers.get("etag"), null);
  });

  test("prd: HSTS added", async () => {
    const res = await fetch(`${prd.base}/nope`);
    assert.equal(res.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");
  });
});

describe("CORS", () => {
  test("foreign origin → 403 registry ForbiddenAccess body, no allow-origin header", async () => {
    const res = await fetch(`${dev.base}/connectivity`, { headers: { ...UA, Origin: FOREIGN } });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    const json = (await res.json()) as { code: number; status: string; data: Record<string, unknown> };
    assert.equal(json.code, 403);
    assert.equal(json.status, "Forbidden");
    assert.equal(json.data.code, "forbidden_access");
    // The rejected origin is not echoed back
    assert.equal(json.data.message, "Origin not allowed");
    assert.equal(typeof json.data.timestamp, "number");
  });

  test("allowed origin → echoed with credentials", async () => {
    const res = await fetch(`${dev.base}/connectivity`, { headers: { ...UA, Origin: ALLOWED } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), ALLOWED);
    assert.equal(res.headers.get("access-control-allow-credentials"), "true");
  });

  test("no Origin (Shortcuts, curl) → passes without CORS headers", async () => {
    const res = await fetch(`${dev.base}/connectivity`, { headers: UA });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  });

  test("preflight from an allowed origin → 204 on any path, before the rate limiter", async () => {
    const res = await fetch(`${dev.base}/budget/1/update`, {
      method: "OPTIONS",
      headers: { Origin: ALLOWED, "Access-Control-Request-Method": "POST" },
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), ALLOWED);
    assert.equal(res.headers.get("access-control-allow-methods"), "GET,POST,OPTIONS"); // G1: no DELETE
    assert.equal(res.headers.get("ratelimit-policy"), null);
  });

  test("preflight from a foreign origin → 403", async () => {
    const res = await fetch(`${dev.base}/budget`, {
      method: "OPTIONS",
      headers: { Origin: FOREIGN, "Access-Control-Request-Method": "POST" },
    });
    assert.equal(res.status, 403);
  });
});
