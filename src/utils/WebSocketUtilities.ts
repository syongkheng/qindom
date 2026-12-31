import type { IncomingMessage, Server } from "http";
import type { Duplex } from "stream";
import type { RawData } from "ws";
import { toMessage } from "./ErrorUtilities.js";
import { createLogRef, logger } from "./logging/Logger.js";
import { recordRequest } from "./logging/RequestRecorder.js";
import { describeError } from "./logging/ErrorDetail.js";

/** Base for parsing the request path only; the host is never used. */
const URL_PARSE_BASE = "http://localhost";
const LOG_TAG = "websocket";

export const HttpStatus = {
  BAD_REQUEST: { code: 400, reason: "Bad Request" },
  UNAUTHORIZED: { code: 401, reason: "Unauthorized" },
  FORBIDDEN: { code: 403, reason: "Forbidden" },
  NOT_FOUND: { code: 404, reason: "Not Found" },
  TOO_MANY_REQUESTS: { code: 429, reason: "Too Many Requests" },
  INTERNAL: { code: 500, reason: "Internal Server Error" },
} as const;
export type HttpStatus = (typeof HttpStatus)[keyof typeof HttpStatus];

export type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

const UPGRADE_REFUSED = "upgrade_refused";

/** `error` is what made it a 500; it goes to the log with its stack, never to the client. */
export function rejectUpgrade(req: IncomingMessage, socket: Duplex, status: HttpStatus, error?: unknown): void {
  try {
    socket.write(`HTTP/1.1 ${status.code} ${status.reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } finally {
    socket.destroy();
    logRefusedUpgrade(req, status, error);
  }
}

/** The same line and record as a refused request. Unknown paths (bots) are printed but not kept. */
function logRefusedUpgrade(req: IncomingMessage, status: HttpStatus, error: unknown): void {
  try {
    recordRequest({
      ref: createLogRef("req"),
      req,
      url: req.url ?? "/",
      status: status.code,
      ms: 0,
      errorCode: UPGRADE_REFUSED,
      error: error === undefined ? status.reason : describeError(error),
      keep: status !== HttpStatus.NOT_FOUND && status !== HttpStatus.BAD_REQUEST,
    });
  } catch (err) {
    logger.error(LOG_TAG, `Failed to log a refused upgrade: ${toMessage(err)}`);
  }
}

export function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** The request path, or null when the URL can't be parsed (e.g. `//`). */
function upgradePath(url: string | undefined): string | null {
  try {
    return new URL(url ?? "/", URL_PARSE_BASE).pathname;
  } catch {
    return null;
  }
}

interface Dispatcher {
  routes: Map<string, UpgradeHandler>;
  listener: UpgradeHandler;
}

const dispatchers = new WeakMap<Server, Dispatcher>();

function createDispatcher(server: Server): Dispatcher {
  const routes = new Map<string, UpgradeHandler>();
  const listener: UpgradeHandler = (req, socket, head) => {
    try {
      socket.on("error", () => socket.destroy());
      const path = upgradePath(req.url);
      const handler = path === null ? undefined : routes.get(path);
      if (handler) handler(req, socket, head);
      else rejectUpgrade(req, socket, path === null ? HttpStatus.BAD_REQUEST : HttpStatus.NOT_FOUND);
    } catch (err) {
      logger.error(LOG_TAG, `upgrade failed: ${toMessage(err)}`);
      socket.destroy();
    }
  };
  server.on("upgrade", listener);
  return { routes, listener };
}

/**
 * Every WebSocket module shares one `upgrade` listener per server: it routes by exact path, refuses
 * anything else (404, or 400 for an unparsable URL) and never throws. Returns the unregister function.
 */
export function registerUpgradeRoutes(server: Server, handlers: Record<string, UpgradeHandler>): () => void {
  const dispatcher = dispatchers.get(server) ?? createDispatcher(server);
  dispatchers.set(server, dispatcher);
  for (const [path, handler] of Object.entries(handlers)) dispatcher.routes.set(path, handler);

  return () => {
    for (const path of Object.keys(handlers)) dispatcher.routes.delete(path);
    if (dispatcher.routes.size > 0) return;
    server.off("upgrade", dispatcher.listener);
    dispatchers.delete(server);
  };
}
