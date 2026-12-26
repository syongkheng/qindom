import { after, before, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { Router } from "express";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { route } from "../utils/RequestUtilities.js";
import { requestLogStore } from "../utils/logging/RequestLogStore.js";
import { TelegramLogSender } from "../utils/logging/TelegramLogSender.js";
import { TelegramLogSubscriptionService } from "../utils/logging/TelegramLogSubscriptionService.js";
import { logger } from "../utils/logging/Logger.js";
import { RequestLogRecord } from "../utils/logging/RequestLog.types.js";
import { RestRequestLogger } from "./RestRequestLogger.js";

// What RestRequestLogger hands to the request log, and what it keeps out of it. Nothing is written or sent.

const stored: RequestLogRecord[] = [];
const alerted: number[][] = [];
let done: () => void = () => {};
let server: Server;
let base = "";

before(async () => {
  mock.method(requestLogStore, "append", async (record: RequestLogRecord) => void stored.push(record));
  mock.method(TelegramLogSender, "send", (chats: number[]) => {
    alerted.push(chats);
    done();
  });
  mock.method(TelegramLogSubscriptionService.prototype, "listSubscribedChatIdsCached", async () => [1]);
  mock.method(TelegramLogSubscriptionService.prototype, "isEnabled", async () => true);
  for (const level of ["info", "warn", "error"] as const) mock.method(logger, level, () => {});

  const router = Router();
  router.get(
    "/ok",
    route("T.ok", "x", (req, cr) => {
      req.user = { id: 7 } as never;
      cr.ok<null>(null);
    }),
  );
  router.get(
    "/missing",
    route("T.missing", "x", () => {
      throw new Exceptions.NotFound("User not found");
    }),
  );
  router.get(
    "/boom",
    route("T.boom", "x", () => {
      throw new Error("kaboom");
    }),
  );
  const app = express();
  app.use("/auth/admin/request-logs", RestRequestLogger, router);
  app.use("/t", RestRequestLogger, router);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  mock.restoreAll();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  stored.length = 0;
  alerted.length = 0;
});

async function hit(path: string) {
  const logged = new Promise<void>((resolve) => (done = resolve));
  const res = await fetch(`${base}${path}`, { headers: { "X-Real-IP": "5.6.7.8", "User-Agent": "secret-agent" } });
  await logged;
  return res;
}

describe("request log records", () => {
  test("a success: id, path without its query, user; no headers", async () => {
    const res = await hit("/t/ok?token=hush");
    assert.equal(stored.length, 1);
    const [record] = stored;
    assert.equal(record.id, res.headers.get("x-request-id"));
    assert.deepEqual(
      [record.method, record.path, record.status, record.errorCode, record.ip, record.userId, record.error],
      ["GET", "/t/ok", 200, null, "5.6.7.8", 7, undefined],
    );
    assert.ok(!JSON.stringify(record).includes("secret-agent"));
  });

  test("a 4xx keeps its message, a 500 its stack", async () => {
    await hit("/t/missing");
    await hit("/t/boom");
    assert.deepEqual([stored[0].errorCode, stored[0].error], ["entity_not_found", "User not found"]);
    assert.equal(stored[1].status, 500);
    assert.match(stored[1].error!, /^Error: kaboom\n\s+at /);
  });

  test("reading the log isn't logged into it and doesn't alert, unless it fails", async () => {
    await hit("/auth/admin/request-logs/ok");
    await hit("/auth/admin/request-logs/missing");
    assert.deepEqual(stored, []);
    assert.deepEqual(alerted, [[], [1]]);
  });
});
