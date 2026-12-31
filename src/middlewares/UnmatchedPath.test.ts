import { test } from "node:test";
import assert from "node:assert/strict";
import { createRoutes } from "../app.js";
import { isKnownRoute } from "./UnmatchedPath.js";
import type KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import type { CameraService } from "../camera/Camera.service.js";

interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
  handle: { stack?: Layer[] };
}

const routes = createRoutes({} as KnexSqlUtilities, {} as CameraService, false);

test("every route in the table is known, with its method", () => {
  let found = 0;
  const walk = (prefix: string, stack: Layer[]) => {
    for (const layer of stack) {
      // the one nested router (Auth.controller.ts)
      if (!layer.route) {
        if (layer.handle.stack) walk(`${prefix}/admin`, layer.handle.stack);
        continue;
      }
      const path = `${prefix}${layer.route.path}`.replace(/:\w+/g, "1").replace(/(?<=.)\/$/, "");
      for (const method of Object.keys(layer.route.methods)) {
        found += 1;
        assert.ok(isKnownRoute(routes, method.toUpperCase(), path), `${method} ${path}`);
        assert.ok(isKnownRoute(routes, "OPTIONS", path), `OPTIONS ${path}`);
      }
    }
  };
  for (const [prefix, , router] of routes) walk(prefix, router.stack as unknown as Layer[]);
  assert.ok(found > 50, `only ${found} routes`);
});

test("paths as Express takes them: any case, a trailing slash, HEAD for GET, a nested router", () => {
  assert.ok(isKnownRoute(routes, "GET", "/Connectivity/"));
  assert.ok(isKnownRoute(routes, "HEAD", "/connectivity"));
  assert.ok(isKnownRoute(routes, "GET", "/auth/admin/users"));
  assert.ok(isKnownRoute(routes, "POST", "/guestbook/join/abc"));
});

test("unknown paths, methods and malformed escapes are not", () => {
  for (const [method, path] of [
    ["GET", "/wp-login.php"],
    ["GET", "/"],
    ["GET", "/connectivityx"],
    ["GET", "/auth/wp-login.php"],
    ["GET", "/auth/admin/.env"],
    ["GET", "/auth/login"],
    ["OPTIONS", "/domains/.git/config"],
    ["GET", "/house/view/%E0%A4%A"],
  ]) {
    assert.equal(isKnownRoute(routes, method, path), false, `${method} ${path}`);
  }
});
