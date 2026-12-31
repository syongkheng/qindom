import { toMessage } from "../utils/ErrorUtilities.js";
import { alertCrash, type CrashAlert } from "./crashAlert.js";
import { logger } from "../utils/logging/Logger.js";
import { describeError } from "../utils/logging/ErrorDetail.js";

export const CRASH_GUARD_TAG = "crashGuard";
export const UNCAUGHT_EXCEPTION = "uncaughtException";
export const UNHANDLED_REJECTION = "unhandledRejection";
export type CrashEventType = typeof UNCAUGHT_EXCEPTION | typeof UNHANDLED_REJECTION;

type ErrorLogger = (serviceName: string, message: string) => void;

/** The subset of `process` the guard needs (a plain EventEmitter in tests). */
export interface CrashGuardTarget {
  on(event: typeof UNCAUGHT_EXCEPTION, listener: (error: unknown) => void): unknown;
  on(event: typeof UNHANDLED_REJECTION, listener: (reason: unknown) => void): unknown;
}

/** "<message>\n<stack and causes>" for an Error, the stringified value otherwise. */
export function describeCrash(error: unknown): string {
  const message = toMessage(error);
  return error instanceof Error && error.stack ? `${message}\n${describeError(error)}` : message;
}

/**
 * Process-level backstop (user decision C2): an error that escapes every handler (a stream or event
 * callback nobody awaits, a forgotten promise) is logged to PM2 with its stack and the process KEEPS
 * RUNNING, so one bad request can't take the API down for everyone. Registering a listener is what
 * stops Node's default exit. Boot failures still exit: `startServer().catch` and `initializeDatabase`.
 * Trade-off documented in config/README.md.
 *
 * Each event is then handed to `alert` (default `alertCrash`: a deduplicated, fire-and-forget Telegram
 * alert once `setupCrashAlerts` ran in prd, user decision X1). The log line comes first, and neither
 * step may throw: an exception thrown inside an `uncaughtException` listener would end the process.
 */
export function installCrashGuard(
  target: CrashGuardTarget = process,
  log: ErrorLogger = logger.error,
  alert: CrashAlert = alertCrash,
) {
  const handle = (type: CrashEventType, error: unknown) => {
    try {
      log(CRASH_GUARD_TAG, `[${type}] process kept running: ${describeCrash(error)}`);
    } catch {
      // A failing logger must not turn the backstop into a crash; the alert below still runs.
    }
    try {
      alert(type, error);
    } catch {
      // alertCrash never throws; this only covers an injected alert.
    }
  };
  target.on(UNCAUGHT_EXCEPTION, (error) => handle(UNCAUGHT_EXCEPTION, error));
  target.on(UNHANDLED_REJECTION, (reason) => handle(UNHANDLED_REJECTION, reason));
}
