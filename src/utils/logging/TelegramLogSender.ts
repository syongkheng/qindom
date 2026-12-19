import { logger } from "./Logger.js";
import { escapeTelegramHtml, getTelegramBotToken, sendTelegramHtml } from "../TelegramUtilities.js";
import { toMessage } from "../ErrorUtilities.js";

const LOG_LABEL = "TelegramLogSender";

export const TelegramLogSender = {
  /** One alert per chat. No bot token → no alerts. Fire-and-forget: a failed send only logs a warning. */
  send(chatIds: number[], line: string): void {
    if (!getTelegramBotToken()) return;
    for (const chatId of chatIds) {
      sendTelegramHtml(chatId, `<code>${escapeTelegramHtml(line)}</code>`).catch((err) =>
        logger.warn(LOG_LABEL, `Log alert not sent: ${toMessage(err)}`),
      );
    }
  },
};
