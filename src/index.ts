// Must stay the first import: loads .env / .env.dev before any other module is evaluated (see config/README.md).
import { ENV_FILE } from "./config/loadEnv.js";
import { APP_ENV } from "./config/env.js";
import { requireAllowedOrigins } from "./config/cors.js";
import { installCrashGuard } from "./config/crashGuard.js";
import { setupCrashAlerts } from "./config/crashAlert.js";
import { initializeDatabase } from "./config/db/mysql.js";
import { createApp } from "./app.js";
import { toMessage } from "./utils/ErrorUtilities.js";
import { getJwtSecret } from "./token/Token.service.js";
import { initTgBot } from "./tgbot/TgBot.bot.js";
import { CameraService } from "./camera/Camera.service.js";
import { CameraRelay } from "./camera/Camera.relay.js";
import { PairingCodeStore } from "./camera/Camera.pairing.js";
import { attachCameraWebSockets } from "./camera/Camera.ws.js";
import { GuestbookRelay } from "./guestbook/Guestbook.relay.js";
import { getNoteKey, NOTE_KEY_ENV } from "./guestbook/Guestbook.notes.js";
import { GuestbookService } from "./guestbook/Guestbook.service.js";
import { attachGuestbookWebSockets } from "./guestbook/Guestbook.ws.js";
import { logger } from "./utils/logging/Logger.js";
import { describeFailure } from "./utils/logging/ErrorDetail.js";

const DEFAULT_PORT = 3000;
const LOG_TAG = "server";

// Log-and-continue backstop for errors that escape every handler while serving (see config/crashGuard.ts).
installCrashGuard();

/** Boot order: env (first import) → JWT secret / ALLOWED_ORIGINS → DB → app (routes, 404, ErrorHandler) → listen → camera + guestbook WS → Telegram. */
async function startServer() {
  getJwtSecret(); // fail fast at boot (PM2 restart loop → deploy health check fails) if JWT_SECRET is missing
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  const allowedOrigins = requireAllowedOrigins(process.env.ALLOWED_ORIGINS); // fail fast like JWT_SECRET
  // the rest of the server does not need it, so this one only shouts
  if (!getNoteKey()) {
    logger.error(LOG_TAG, `${NOTE_KEY_ENV} is missing or not 64 hex characters: secret guestbook notes are refused`);
  }

  const db = await initializeDatabase(); // exits the process if the DB is unreachable

  // Camera relay state is in memory (single PM2 process); device bindings are in tb_camera_device.
  const cameraRelay = new CameraRelay();
  const cameraService = new CameraService(db, cameraRelay, new PairingCodeStore());

  const guestbookRelay = new GuestbookRelay(); // in-memory rooms, one per guestbook
  const app = createApp({ db, cameraService, guestbookRelay, allowedOrigins });

  const server = app.listen(port, () => {
    logger.info(LOG_TAG, `Server started on port: ${port}`);
    logger.info(LOG_TAG, `Environment: ${APP_ENV} (env file: ${ENV_FILE})`);
    // From here on the crash guard also alerts the ticked admins (prd + bot token only, deduplicated).
    setupCrashAlerts(db);
    // Telegram bot polling is the only place a new admin's chat_id is captured (/start, for
    // tb_telegram_admin). The CDN upload/serve path doesn't need it. polling_error is caught and
    // logged in TgBot.bot.ts, and a failed start is logged here, so neither can crash the server.
    initTgBot(db).catch((err) => logger.error("TgBot", describeFailure(err)));
  });

  // WebSocket upgrades bypass Express middleware; auth happens in the upgrade handler.
  attachCameraWebSockets(server, { service: cameraService, relay: cameraRelay, allowedOrigins });
  attachGuestbookWebSockets(server, {
    service: new GuestbookService(db, guestbookRelay),
    relay: guestbookRelay,
    allowedOrigins,
  });
}

// A boot failure (e.g. missing JWT_SECRET or ALLOWED_ORIGINS) exits non-zero; the crash guard doesn't cover it.
startServer().catch((err) => {
  logger.error(LOG_TAG, `Startup failed: ${toMessage(err)}`);
  process.exit(1);
});
