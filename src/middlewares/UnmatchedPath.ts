import type { RequestHandler, Router } from "express";

// Which requests no route answers. Decided before CORS, the limiter and the body parsers can refuse
// them, so a bot's scan is never kept in the request log however it ends.

/** The parts of a router's layers read here (`router` 2.x); `UnmatchedPath.test.ts` pins them to the route table. */
interface Layer {
  match(path: string): boolean;
  /** The part of the path the last `match` consumed. */
  path?: string;
  route?: { methods: Record<string, boolean> };
  handle: { stack?: Layer[] };
}

type Routes = readonly (readonly [prefix: string, preset: unknown, router: Router])[];

function inStack(stack: Layer[], path: string, method: string | undefined): boolean {
  return stack.some((layer) => {
    if (!layer.match(path)) return false;
    if (layer.route) return !method || !!layer.route.methods[method] || !!layer.route.methods._all;
    const nested = layer.handle.stack;
    return !!nested && inStack(nested, path.slice(layer.path!.length) || "/", method);
  });
}

/** A preflight (`OPTIONS`) asks about the path alone. */
export function isKnownRoute(routes: Routes, method: string, path: string): boolean {
  const verb = method === "OPTIONS" ? undefined : method === "HEAD" ? "get" : method.toLowerCase();
  const lower = path.toLowerCase();
  return routes.some(([prefix, , router]) => {
    if (lower !== prefix && !lower.startsWith(`${prefix}/`)) return false;
    try {
      return inStack(router.stack as unknown as Layer[], path.slice(prefix.length) || "/", verb);
    } catch {
      return false; // the router throws on a malformed %-escape in a parameter
    }
  });
}

export const markUnmatched =
  (routes: Routes): RequestHandler =>
  (req, res, next) => {
    res.locals.unmatched = !isKnownRoute(routes, req.method, req.path);
    next();
  };
