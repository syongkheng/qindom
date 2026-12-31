import type { IncomingMessage, Server } from "http";
import type { Duplex } from "stream";
import { RawData, WebSocket, WebSocketServer } from "ws";
import { Time } from "../constants/Time.js";
import { createUpgradeLimiter, UpgradeLimiter } from "../middlewares/RateLimiter.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { logger } from "../utils/logging/Logger.js";
import { HttpStatus, registerUpgradeRoutes, rejectUpgrade, toBuffer } from "../utils/WebSocketUtilities.js";
import { SCREEN_ID_PATTERN, WALL_MAX_PAYLOAD_BYTES } from "./Guestbook.constants.js";
import { GUESTBOOK_CLOSE_UNAUTHORISED, GuestbookRelay } from "./Guestbook.relay.js";
import type { GuestbookService } from "./Guestbook.service.js";
import { parsePlayedReport } from "./Guestbook.validator.js";

export const GUESTBOOK_WS_PHONE_PATH = "/guestbook/ws/phone";
export const GUESTBOOK_WS_WALL_PATH = "/guestbook/ws/wall";

const LOG_TAG = "guestbook";
/** Under nginx's 60 s proxy_read_timeout and Cloudflare's 100 s idle limit. */
const HEARTBEAT_MS = 25 * Time.SECOND_MS;
const AUTH_TIMEOUT_MS = 5 * Time.SECOND_MS;
/** Phones only send tiny JSON; anything larger closes the socket (1009). Walls have their own limit. */
const PHONE_MAX_PAYLOAD_BYTES = 1024;
/** Generous: every phone at the venue shares one IP and reconnects when its screen wakes. */
export const GUESTBOOK_UPGRADE_LIMIT = 1200;
const CLOSE_INTERNAL_ERROR = 1011;

export interface GuestbookWebSocketDeps {
  service: Pick<GuestbookService, "authenticateGuest" | "authenticateWall" | "wallSnapshot" | "recordPlayed">;
  relay: GuestbookRelay;
  allowedOrigins: readonly string[];
  authTimeoutMs?: number;
  upgradeLimiter?: UpgradeLimiter;
}

export interface GuestbookWebSockets {
  close(): void;
}

type Message = Record<string, unknown>;
type MessageHandler = (message: Message) => void;

function parse(data: RawData, isBinary: boolean): Message | null {
  if (isBinary) return null;
  try {
    const parsed = JSON.parse(toBuffer(data).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * `/guestbook/ws/phone` and `/guestbook/ws/wall`. Both need an allowed `Origin`, then authenticate with
 * their first message (`{type:"auth"}`), so no secret is ever in a URL. Socket callbacks never throw.
 */
export function attachGuestbookWebSockets(server: Server, deps: GuestbookWebSocketDeps): GuestbookWebSockets {
  const { service, relay, allowedOrigins } = deps;
  const limiter =
    deps.upgradeLimiter ?? createUpgradeLimiter({ windowMs: Time.MINUTE_MS, limit: GUESTBOOK_UPGRADE_LIMIT });
  const logError = (what: string, err: unknown) => logger.error(LOG_TAG, `${what} failed: ${toMessage(err)}`);
  const socketServer = (maxPayload: number) => {
    const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload });
    wss.on("error", (err) => logError("WebSocket server", err));
    return wss;
  };
  // two, so that the walls' larger frames don't raise the limit for every phone
  const phoneServer = socketServer(PHONE_MAX_PAYLOAD_BYTES);
  const wallServer = socketServer(WALL_MAX_PAYLOAD_BYTES);
  const servers = [phoneServer, wallServer];

  const alive = new WeakMap<WebSocket, boolean>();
  const heartbeat = setInterval(() => {
    for (const ws of servers.flatMap((wss) => [...wss.clients])) {
      try {
        if (alive.get(ws) === false) ws.terminate();
        else {
          alive.set(ws, false);
          ws.ping();
        }
      } catch (err) {
        logError("heartbeat", err);
      }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  /**
   * Waits for the auth message, then hands later messages to the handler `authenticate` returns
   * (null = refused). Messages arriving while the check runs are ignored.
   */
  function accept(ws: WebSocket, label: string, authenticate: (auth: Message) => Promise<MessageHandler | null>) {
    let handler: MessageHandler | null = null;
    let authenticating = false;
    const timer = setTimeout(
      () => ws.close(GUESTBOOK_CLOSE_UNAUTHORISED, "auth timeout"),
      deps.authTimeoutMs ?? AUTH_TIMEOUT_MS,
    );
    const fail = (err: unknown) => {
      logError(label, err);
      ws.close(CLOSE_INTERNAL_ERROR, "internal error");
    };

    alive.set(ws, true);
    ws.on("pong", () => alive.set(ws, true));
    ws.on("error", () => ws.terminate());
    ws.on("close", () => clearTimeout(timer));
    ws.on("message", (data, isBinary) => {
      try {
        const message = parse(data, isBinary);
        if (handler) {
          if (message) handler(message);
          return;
        }
        if (authenticating) return;
        authenticating = true;
        clearTimeout(timer);
        if (message?.type !== "auth") return ws.close(GUESTBOOK_CLOSE_UNAUTHORISED, "auth required");
        authenticate(message)
          .then((next) => {
            if (next) handler = next;
            else ws.close(GUESTBOOK_CLOSE_UNAUTHORISED, "unauthorised");
          })
          .catch(fail);
      } catch (err) {
        fail(err);
      }
    });
  }

  const onPhone = (ws: WebSocket) =>
    accept(ws, "phone", async (auth) => {
      const guest = typeof auth.token === "string" ? await service.authenticateGuest(auth.token) : null;
      if (!guest || ws.readyState !== WebSocket.OPEN) return null;
      const conn = relay.addPhone(ws, guest.eventId, guest.guestId);
      if (!conn) return () => {}; // full: the relay closed it, and the phone tries again later
      ws.on("close", () => relay.removePhone(conn));
      return (message) => {
        if (message.type === "action") relay.onAction(conn, message.action);
        else if (message.type === "watch") relay.onWatch(conn, message.on);
      };
    });

  const onWall = (ws: WebSocket) =>
    accept(ws, "wall", async (auth) => {
      const event = await service.authenticateWall(auth.key);
      if (!event || ws.readyState !== WebSocket.OPEN) return null;
      // Registered before the snapshot is read, so no change falls between the two.
      const screenId = typeof auth.screen === "string" && SCREEN_ID_PATTERN.test(auth.screen) ? auth.screen : null;
      const conn = relay.addWall(ws, event.id!, screenId, auth.off === true);
      if (!conn) return () => {};
      ws.on("close", () => relay.removeWall(conn));
      relay.sendSnapshot(conn, await service.wallSnapshot(event));
      return (message) => {
        if (message.type === "scene") relay.onScene(conn, message);
        else if (message.type === "stage") relay.onStage(conn, message.stage);
        else if (message.type === "hush") relay.onHush(conn);
        // the allowance comes first: a report over it is neither read nor queued
        else if (message.type === "played" && relay.allowPlayed(conn)) {
          const played = parsePlayedReport(message);
          // by its screen id a screen is still itself after reconnecting
          if (played) {
            relay.onPlayed(conn, played.cue, played.agoMs);
            // a screen keeps a numbered report until it hears back, and sends it again if it has not
            const done = () => void (played.id && relay.ackPlayed(conn, played.id));
            service.recordPlayed(event.id!, screenId ?? conn, played).then(done, (err) => logError("moment", err));
          }
        }
      };
    });

  const handle =
    (wss: WebSocketServer, onSocket: (ws: WebSocket) => void) =>
    (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (!limiter.allow(req)) return rejectUpgrade(req, socket, HttpStatus.TOO_MANY_REQUESTS);
      const origin = req.headers.origin;
      if (!origin || !allowedOrigins.includes(origin)) return rejectUpgrade(req, socket, HttpStatus.FORBIDDEN);
      wss.handleUpgrade(req, socket, head, onSocket);
    };

  const unregister = registerUpgradeRoutes(server, {
    [GUESTBOOK_WS_PHONE_PATH]: handle(phoneServer, onPhone),
    [GUESTBOOK_WS_WALL_PATH]: handle(wallServer, onWall),
  });

  return {
    close() {
      clearInterval(heartbeat);
      unregister();
      for (const wss of servers) {
        for (const ws of wss.clients) ws.terminate();
        wss.close();
      }
    },
  };
}
