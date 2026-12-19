import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { ITB_TELEGRAM_ADMIN } from "../models/databases/tb_telegram_admin.js";
import { TgAdminDto, WHITELIST_REMOVED_STATUS } from "./TgBot.types.js";

const TELEGRAM_ADMIN_TABLE = "tb_telegram_admin";
const ADMIN_COLUMNS = ["id", "telegram_user_id", "added_dt"] as const;

type TgAdminRow = Pick<ITB_TELEGRAM_ADMIN, (typeof ADMIN_COLUMNS)[number]>;

export function toTgAdminDto(row: TgAdminRow): TgAdminDto {
  return { id: row.id!, telegramUserId: row.telegram_user_id, addedAt: row.added_dt };
}

/**
 * Owns the bot-admin writes to `tb_telegram_admin`. `TelegramLogSubscriptionService` also reads
 * the whitelist to fan out log alerts.
 */
export class TgBotService {
  constructor(private db: KnexSqlUtilities) {}

  // ── Bot admins (tb_telegram_admin) ──

  /** Active bot admins, most recently added first. */
  async listAdmins(): Promise<TgAdminDto[]> {
    const rows = await this.db.find<ITB_TELEGRAM_ADMIN>(
      TELEGRAM_ADMIN_TABLE,
      { record_status: RecordStatus.ACTIVE },
      { orderBy: "added_dt", orderDirection: "desc", columns: ADMIN_COLUMNS },
    );
    return rows.map(toTgAdminDto);
  }

  async isWhitelisted(telegramUserId: number): Promise<boolean> {
    const row = await this.db.findOne<ITB_TELEGRAM_ADMIN>(
      TELEGRAM_ADMIN_TABLE,
      { telegram_user_id: telegramUserId, record_status: RecordStatus.ACTIVE },
      ["id"],
    );
    return !!row;
  }

  /** Remembers the admin's private chat with the bot (set on /start); it receives log alerts. */
  async storeAdminChatId(telegramUserId: number, chatId: number): Promise<void> {
    await this.db.update<ITB_TELEGRAM_ADMIN>(
      TELEGRAM_ADMIN_TABLE,
      { telegram_user_id: telegramUserId, record_status: RecordStatus.ACTIVE },
      { telegram_chat_id: chatId },
    );
  }

  /** Idempotent: an active admin is left alone, a removed one is reactivated (keeping its chat id). */
  async addToWhitelist(telegramUserId: number): Promise<void> {
    const existing = await this.db.findOne<ITB_TELEGRAM_ADMIN>(
      TELEGRAM_ADMIN_TABLE,
      { telegram_user_id: telegramUserId },
      ["id", "record_status"],
    );
    if (existing?.record_status === RecordStatus.ACTIVE) {
      return;
    }
    if (existing) {
      await this.db.update<ITB_TELEGRAM_ADMIN>(
        TELEGRAM_ADMIN_TABLE,
        { telegram_user_id: telegramUserId },
        { record_status: RecordStatus.ACTIVE },
      );

      return;
    }
    await this.db.insert<ITB_TELEGRAM_ADMIN>(TELEGRAM_ADMIN_TABLE, {
      telegram_user_id: telegramUserId,
      added_dt: Date.now(),
      record_status: RecordStatus.ACTIVE,
    });
  }

  /** Returns false when the user wasn't an active admin. */
  async removeFromWhitelist(telegramUserId: number): Promise<boolean> {
    const existing = await this.db.findOne<ITB_TELEGRAM_ADMIN>(
      TELEGRAM_ADMIN_TABLE,
      { telegram_user_id: telegramUserId, record_status: RecordStatus.ACTIVE },
      ["id"],
    );
    if (!existing) return false;
    await this.db.update<ITB_TELEGRAM_ADMIN>(
      TELEGRAM_ADMIN_TABLE,
      { telegram_user_id: telegramUserId },
      { record_status: WHITELIST_REMOVED_STATUS },
    );
    return true;
  }
}
