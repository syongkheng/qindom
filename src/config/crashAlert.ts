import type KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { APP_ENV, IS_PRD } from "./env.js";
import { Time } from "../constants/Time.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { LoggingUtilities } from "../utils/logging/LoggingUtilities.js";
import { maskEmailsInText, redactTextForLog } from "../utils/logging/LogRedaction.js";
import { TelegramLogSubscriptionService } from "../utils/logging/TelegramLogSubscriptionService.js";
import { escapeTelegramHtml, getTelegramBotToken, sendTelegramHtml } from "../utils/TelegramUtilities.js";
import type { CrashEventType } from "./crashGuard.js";

const LOG_LABEL = "crashAlert";

/** The same event type + message is alerted at most once per window (a crash loop repeats one error). */
export const CRASH_ALERT_DEDUPE_WINDOW_MS = 5 * Time.MINUTE_MS;
/** At most this many alerts per window across all messages (a loop whose message varies, e.g. carries an id). */
export const CRASH_ALERT_MAX_PER_WINDOW = 10;
/** Code points kept of the error message and of the stack (Telegram's limit is 4096 per message). */
export const CRASH_ALERT_MESSAGE_MAX_CHARS = 500;
export const CRASH_ALERT_STACK_MAX_CHARS = 1500;
const TRUNCATION_MARK = "…";

export type CrashAlert = (type: CrashEventType, error: unknown) => void;
/** Sends one already-escaped HTML alert to every recipient; may reject (the alerter catches). */
export type CrashAlertSend = (html: string) => Promise<void>;
type Warn = (serviceName: string, message: string) => void;

export interface CrashAlerterOptions {
  send: CrashAlertSend;
  /** Checked on every crash (env read lazily): false → nothing is sent. */
  isEnabled: () => boolean;
  warn?: Warn;
  now?: () => number;
}

/** First `max` code points, with a mark when something was cut. */
export function truncateText(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("") + TRUNCATION_MARK;
}

/** Same best-effort scrubbing as the PM2 lines (secrets by field name, emails masked), then truncated. */
const scrub = (text: string, max: number) => truncateText(maskEmailsInText(redactTextForLog(text)), max);

/** Telegram HTML: event type, environment, message and a truncated stack. Every value is escaped here. */
export function buildCrashAlertHtml(type: CrashEventType, error: unknown, env: string = APP_ENV): string {
  const message = scrub(toMessage(error), CRASH_ALERT_MESSAGE_MAX_CHARS);
  const stack = error instanceof Error && error.stack ? scrub(error.stack, CRASH_ALERT_STACK_MAX_CHARS) : undefined;
  const lines = [
    "🚨 <b>Process error (kept running)</b>",
    `Event: <code>${escapeTelegramHtml(type)}</code> · Env: <code>${escapeTelegramHtml(env)}</code>`,
    `Message: <code>${escapeTelegramHtml(message)}</code>`,
  ];
  if (stack) lines.push(`<pre>${escapeTelegramHtml(stack)}</pre>`);
  return lines.join("\n");
}

/** A logger that can't throw (a throwing logger inside the guard would itself be uncaught). */
const safely =
  (warn: Warn): Warn =>
  (serviceName, message) => {
    try {
      warn(serviceName, message);
    } catch {
      // Nothing left to report to.
    }
  };

/**
 * The crash guard's Telegram path. Never throws and never rejects, so it can't loop back into the
 * guard: the synchronous part is wrapped (and not re-entrant), the send is fire-and-forget with its
 * rejection caught, and a crash loop is bounded by the per-message dedupe and the per-window cap.
 */
export function createCrashAlerter({
  send,
  isEnabled,
  warn = LoggingUtilities.service.warn,
  now = Date.now,
}: CrashAlerterOptions): CrashAlert {
  const log = safely(warn);
  const lastSentAt = new Map<string, number>();
  let windowSends: number[] = [];
  let alerting = false;

  // Entries older than the window are dropped, so memory stays at most CRASH_ALERT_MAX_PER_WINDOW keys.
  const prune = (at: number) => {
    for (const [key, sentAt] of lastSentAt) {
      if (at - sentAt >= CRASH_ALERT_DEDUPE_WINDOW_MS) lastSentAt.delete(key);
    }
    windowSends = windowSends.filter((sentAt) => at - sentAt < CRASH_ALERT_DEDUPE_WINDOW_MS);
  };

  return (type, error) => {
    if (alerting) return;
    alerting = true;
    try {
      if (!isEnabled()) return;
      const at = now();
      const key = `${type}:${toMessage(error)}`;
      const previous = lastSentAt.get(key);
      if (previous !== undefined && at - previous < CRASH_ALERT_DEDUPE_WINDOW_MS) return;
      prune(at);
      if (windowSends.length >= CRASH_ALERT_MAX_PER_WINDOW) return;

      lastSentAt.set(key, at);
      windowSends.push(at);
      send(buildCrashAlertHtml(type, error)).catch((err: unknown) =>
        log(LOG_LABEL, `Crash alert not sent: ${toMessage(err)}`),
      );
    } catch (err) {
      log(LOG_LABEL, `Crash alert failed: ${toMessage(err)}`);
    } finally {
      alerting = false;
    }
  };
}

let activeAlerter: CrashAlert | undefined;

/** What the crash guard calls: a no-op until `setupCrashAlerts` ran (boot, before the DB is up, logs only). */
export function alertCrash(type: CrashEventType, error: unknown): void {
  activeAlerter?.(type, error);
}

/** Test hook: back to log-only. */
export function resetCrashAlerts(): void {
  activeAlerter = undefined;
}

/** Bot configured (token, read on every crash) and production: dev crashes stay in the console. */
export const crashAlertsEnabled = (isPrd: boolean = IS_PRD) => isPrd && !!getTelegramBotToken();

/**
 * Called once at boot after the DB is up (the chats come from `tb_tg_stats_whitelist`, like the
 * request-log error alerts that go to every subscribed chat). Sends only in prd with a bot token.
 */
export function setupCrashAlerts(db: KnexSqlUtilities, { isPrd = IS_PRD }: { isPrd?: boolean } = {}): void {
  const subscriptions = new TelegramLogSubscriptionService(db);
  activeAlerter = createCrashAlerter({
    isEnabled: () => crashAlertsEnabled(isPrd),
    send: async (html) => {
      const chatIds = await subscriptions.listSubscribedChatIdsCached();
      await Promise.all(chatIds.map((chatId) => sendTelegramHtml(chatId, html)));
    },
  });
}
