import TelegramBot, { type Message } from "node-telegram-bot-api";
import { toMessage } from "../utils/ErrorUtilities.js";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { TgBotService } from "./TgBot.service.js";
import { getTelegramBotToken, TELEGRAM_BOT_TOKEN_ENV } from "../utils/TelegramUtilities.js";
import { logger } from "../utils/logging/Logger.js";

const CONTACT_EMAIL = "yongkhengs@gmail.com";

const ADMIN_MENU = "Commands:\n  /help — show this message";

type CommandHandler = (msg: Message) => Promise<void>;

/**
 * The admin bot (polling). A whitelisted admin's (`tb_tg_stats_whitelist`) `/start` in a private chat
 * stores the chat id that log alerts and contact-form messages go to. Not started without a token.
 */
export async function initTgBot(db: KnexSqlUtilities): Promise<void> {
  const token = getTelegramBotToken();
  if (!token) {
    logger.info("TgBot", `${TELEGRAM_BOT_TOKEN_ENV} not set — bot not started`);
    return;
  }

  const svc = new TgBotService(db);
  const bot = new TelegramBot(token, { polling: true });

  logger.info("TgBot", "Telegram bot started (polling)");

  // The library doesn't await handlers: log a failure instead of leaving an unhandled rejection.
  const command = (name: string, handler: CommandHandler) =>
    bot.onText(new RegExp(`\\/${name}`), (msg) => {
      handler(msg).catch((err) => logger.error(`TgBot./${name}`, toMessage(err)));
    });

  command("start", async (msg) => {
    const chatId = msg.chat.id;
    const fromId = msg.from!.id;
    if (!(await svc.isWhitelisted(fromId))) {
      await bot.sendMessage(
        chatId,
        "⛔ You don't have access to this bot.\n\n" +
          `If you should have access (e.g. to receive Telegram log alerts), contact ${CONTACT_EMAIL} ` +
          `and include your Telegram user ID: ${fromId}`,
      );
      return;
    }
    if (msg.chat.type === "private") {
      await svc.storeAdminChatId(fromId, chatId);
    }
    await bot.sendMessage(
      chatId,
      "👋 Welcome, admin! You're now set up to receive Telegram log alerts for all backend " +
        `modules by default — contact ${CONTACT_EMAIL} to fine-tune which modules alert you.\n\n${ADMIN_MENU}`,
    );
  });

  command("help", async (msg) => {
    if (!(await svc.isWhitelisted(msg.from!.id))) return;
    await bot.sendMessage(msg.chat.id, ADMIN_MENU);
  });

  bot.on("polling_error", (err) => {
    logger.error("TgBot.polling", err.message);
  });
}
