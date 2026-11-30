import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { LoggingUtilities } from "../utils/logging/LoggingUtilities.js";
import { TelegramLogSubscriptionService } from "../utils/logging/TelegramLogSubscriptionService.js";
import { escapeTelegramHtml, getTelegramBotToken, sendTelegramHtml } from "../utils/TelegramUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { IRequestLogContext } from "../models/IRequestLogContext.js";
import { APP_TIMEZONE } from "../constants/Locale.js";
import { ContactMessageBody } from "./Contact.types.js";

/**
 * fndom contact form (privacy page), POST /contact/message. Nothing is stored: the message is relayed
 * to the owner's Telegram chat(s), so no email address of ours is ever shown to the visitor.
 */

/** Analytics system whose `allowed_origins` gate this form. */
export const CONTACT_SYSTEM = "fndom";
const LOG_LABEL = "ContactService.submit";
const TELEGRAM_SERVICE = "Telegram";

export const isSpam = (body: Pick<ContactMessageBody, "website">) => body.website.trim() !== "";

/** Telegram `parse_mode: "HTML"` text for one message. Takes plain text and escapes it. */
export function renderContactMessage(body: ContactMessageBody, receivedAt = new Date()): string {
  const when = receivedAt.toLocaleString("en-SG", { timeZone: APP_TIMEZONE });
  return [
    "📬 <b>Awense contact form</b>",
    "",
    `✉️ Reply to: <code>${escapeTelegramHtml(body.email)}</code>`,
    `🕒 ${escapeTelegramHtml(when)} (Singapore)`,
    "",
    escapeTelegramHtml(body.message),
  ].join("\n");
}

export class ContactService {
  private readonly subscriptions: TelegramLogSubscriptionService;

  constructor(db: KnexSqlUtilities) {
    this.subscriptions = new TelegramLogSubscriptionService(db);
  }

  /**
   * Sends the message to every subscribed Telegram chat (the whitelisted admins who have DM'd the bot).
   * Honeypot hits are dropped silently. No bot token or no chat → 500 (server config); a send that
   * fails for every chat → 502. One chat failing while another succeeds still counts as delivered.
   */
  async submit(body: ContactMessageBody, logContext?: IRequestLogContext): Promise<void> {
    const event = LoggingUtilities.request.branch(logContext, "SERVICE", "Relay contact message");
    if (isSpam(body)) {
      if (event) event.detail = "honeypot filled, dropped";
      return;
    }
    if (!getTelegramBotToken()) {
      LoggingUtilities.service.error(LOG_LABEL, "Telegram bot token is not set");
      throw new Exceptions.Unknown();
    }
    const chatIds = await this.subscriptions.listSubscribedChatIdsCached(logContext);
    if (chatIds.length === 0) {
      LoggingUtilities.service.error(LOG_LABEL, "No subscribed Telegram chat to deliver to");
      throw new Exceptions.Unknown();
    }

    const text = renderContactMessage(body);
    const results = await Promise.allSettled(chatIds.map((chatId) => sendTelegramHtml(chatId, text)));
    const delivered = results.filter((r) => r.status === "fulfilled").length;
    for (const r of results) {
      if (r.status === "rejected") LoggingUtilities.service.warn(LOG_LABEL, `Send failed: ${toMessage(r.reason)}`);
    }
    if (event) event.detail = `delivered to ${delivered}/${chatIds.length} chat(s)`;
    if (delivered === 0) throw new Exceptions.ExternalRequest(TELEGRAM_SERVICE);
  }
}
