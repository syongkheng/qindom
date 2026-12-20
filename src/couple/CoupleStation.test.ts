import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { ErrorHandler } from "../middlewares/ErrorHandler.js";
import { STATION_TOKEN_HEADER } from "../middlewares/RateLimiter.js";
import createCoupleStationController from "./CoupleStation.controller.js";

const FAILURE_LIMIT = 20;

describe("station failure limiter", () => {
  let server: http.Server;
  let base = "";

  before(async () => {
    const bigDay = {
      authenticate: async (token?: string) => {
        if (token === "locked") throw new Exceptions.FeatureLocked();
        if (token !== "good") throw new Exceptions.ForbiddenAccess("Forbidden");
        return {};
      },
      stationPass: async () => {
        throw new Exceptions.NotFound("Pass not found");
      },
    } as never;
    const app = express();
    app.use(express.json());
    app.use("/station", createCoupleStationController(bigDay));
    app.use(ErrorHandler);
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/station`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const call = (path: string, token: string | undefined, ip: string) =>
    fetch(`${base}${path}`, { headers: { "X-Real-IP": ip, ...(token ? { [STATION_TOKEN_HEADER]: token } : {}) } });

  test("404s from a valid token (mis-scanned QR) never lock the venue's IP", async () => {
    for (let i = 0; i < FAILURE_LIMIT + 5; i++) {
      assert.equal((await call("/passes/ABCD2345", "good", "203.0.113.1")).status, 404);
    }
  });

  test("missing or unknown tokens count, and the next call is a 429", async () => {
    for (let i = 0; i < FAILURE_LIMIT; i++) {
      assert.equal((await call("/session", i % 2 ? "bad" : undefined, "203.0.113.2")).status, 403);
    }
    const r = await call("/session", "good", "203.0.113.2");
    assert.equal(r.status, 429);
  });

  test("a locked feature (valid token, no pass) is not a token failure", async () => {
    for (let i = 0; i < FAILURE_LIMIT + 2; i++) {
      assert.equal((await call("/session", "locked", "203.0.113.3")).status, 403);
    }
    assert.notEqual((await call("/session", "locked", "203.0.113.3")).status, 429);
  });
});
