import type { RecordStatus } from "../../constants/RecordStatus.js";
import type { WhitelistRemovedStatus } from "../../tgbot/TgBot.types.js";

export interface ITB_TELEGRAM_ADMIN {
  id?: number;
  telegram_user_id: number;
  telegram_chat_id?: number | null;
  added_dt: number;
  /** 1 = gets the server's Telegram messages. New admins don't. */
  receives_alerts?: number;
  record_status: RecordStatus | WhitelistRemovedStatus; // "I" = removed admin (legacy value)
}
