import type { IncomingMessage } from "node:http";
import { Request, RequestHandler, Response } from "express";
import { BaseException, Exceptions } from "../exceptions/AppExceptions.js";
import { IDecodedTokenUser } from "../token/Token.types.js";
import { ControllerResponse } from "../models/responses/ControllerResponse.js";

const MIN_SERVER_ERROR = 500;

/** Shown when neither X-Real-IP nor the socket address is known. */
export const UNKNOWN_IP = "Unknown";

/**
 * The caller's IP for logs, alerts and stored request metadata: nginx's `X-Real-IP` (the real client,
 * see MINDMAP "Infrastructure"), else the socket address. Always a string (`String(...)`), so a
 * header that arrives as an array can't break string handling downstream. Rate limiters key on
 * their own IPv6-collapsed variant in `middlewares/RateLimiter.ts`.
 */
export function clientIp(req: IncomingMessage): string {
  return String(req.headers["x-real-ip"] || req.socket.remoteAddress || UNKNOWN_IP);
}

export function getUser(req: Request): IDecodedTokenUser {
  if (!req.user) throw new Exceptions.UnauthorizedAccess();
  return req.user;
}

/**
 * The user resolved by `RequestApiKeyFilter` (x-api-key routes). It stores the id in
 * `req.apiKeyUserId`, not `req.user`; throws 401 if it's missing.
 */
export function getApiKeyUserId(req: Request): number {
  const userId = req.apiKeyUserId;
  if (typeof userId !== "number") throw new Exceptions.UnauthorizedAccess();
  return userId;
}

export function hasRole(req: Request, ...roles: string[]): boolean {
  return roles.some((r) => req.user?.roles?.includes(r) ?? false);
}

/** Throws `Exceptions.ForbiddenAccess` unless the user has at least one of `roles`. */
export function requireRole(req: Request, ...roles: string[]): void {
  if (!hasRole(req, ...roles)) throw new Exceptions.ForbiddenAccess("Insufficient permissions");
}

export function handleException(err: unknown, cr: ControllerResponse, logLabel: string, fallback: string): Response {
  if (err instanceof BaseException) {
    if (err.httpStatus >= MIN_SERVER_ERROR) cr.noteError(logLabel, err);
    return cr.result(err.httpStatus, err.name, err.toResponseMessage());
  }
  return cr.ko(fallback, { source: logLabel, error: err });
}

export type RouteHandler<R extends Request = Request> = (
  req: R,
  cr: ControllerResponse,
  res: Response,
) => Promise<Response | void> | Response | void;

/**
 * Wraps a controller handler with the standard response + exception plumbing:
 * builds the `ControllerResponse`, and routes any thrown error through
 * `handleException` (typed `BaseException` → their status, anything else → 500 with `fallback`).
 *
 * @param label    `"<Module>Controller.<METHOD> <path>"`, used in logs
 * @param fallback client-facing message for unexpected (non-typed) errors
 */
export function route<R extends Request = Request>(
  label: string,
  fallback: string,
  handler: RouteHandler<R>,
): RequestHandler {
  return async (req, res) => {
    const cr = new ControllerResponse(req, res);
    try {
      await handler(req as R, cr, res);
    } catch (err) {
      handleException(err, cr, label, fallback);
    }
  };
}
