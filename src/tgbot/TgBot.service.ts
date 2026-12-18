import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { ITB_TG_STATS_WHITELIST } from "../models/databases/tb_tg_stats_whitelist.js";
import { TgAdminDto, WHITELIST_REMOVED_STATUS } from "./TgBot.types.js";
import { trace } from "../utils/logging/Trace.js";

const TG_STATS_WHITELIST_TABLE = "tb_tg_stats_whitelist";
const ADMIN_COLUMNS = ["id", "telegram_user_id", "added_dt"] as const;

type TgAdminRow = Pick<ITB_TG_STATS_WHITELIST, (typeof ADMIN_COLUMNS)[number]>;

export function toTgAdminDto(row: TgAdminRow): TgAdminDto {
  return { id: row.id!, telegramUserId: row.telegram_user_id, addedAt: row.added_dt };
}

/**
 * Owns the bot-admin writes to `tb_tg_stats_whitelist`. `TelegramLogSubscriptionService` also reads
 * the whitelist to fan out log alerts.
 */
export class TgBotService {
  constructor(private db: KnexSqlUtilities) {}

  // ── Bot admins (tb_tg_stats_whitelist) ──

  /** Active bot admins, most recently added first. */
  listAdmins(): Promise<TgAdminDto[]> {
    return trace.step("SERVICE", "List bot admins", async () => {
      const rows = await this.db.find<ITB_TG_STATS_WHITELIST>(
        TG_STATS_WHITELIST_TABLE,
        { record_status: RecordStatus.ACTIVE },
        { orderBy: "added_dt", orderDirection: "desc", columns: ADMIN_COLUMNS },
      );
      return rows.map(toTgAdminDto);
    });
  }

  isWhitelisted(telegramUserId: number): Promise<boolean> {
    return trace.step("SERVICE", "Check bot admin", async () => {
      const row = await this.db.findOne<ITB_TG_STATS_WHITELIST>(
        TG_STATS_WHITELIST_TABLE,
        { telegram_user_id: telegramUserId, record_status: RecordStatus.ACTIVE },
        ["id"],
      );
      return !!row;
    });
  }

  /** Remembers the admin's private chat with the bot (set on /start); it receives log alerts. */
  storeAdminChatId(telegramUserId: number, chatId: number): Promise<void> {
    return trace.step("SERVICE", "Store bot admin chat id", async () => {
      await this.db.update<ITB_TG_STATS_WHITELIST>(
        TG_STATS_WHITELIST_TABLE,
        { telegram_user_id: telegramUserId, record_status: RecordStatus.ACTIVE },
        { telegram_chat_id: chatId },
      );
    });
  }

  /** Idempotent: an active admin is left alone, a removed one is reactivated (keeping its chat id). */
  addToWhitelist(telegramUserId: number): Promise<void> {
    return trace.step("SERVICE", "Add bot admin", async (step) => {
      const existing = await this.db.findOne<ITB_TG_STATS_WHITELIST>(
        TG_STATS_WHITELIST_TABLE,
        { telegram_user_id: telegramUserId },
        ["id", "record_status"],
      );
      if (existing?.record_status === RecordStatus.ACTIVE) {
        step.done("already active");
        return;
      }
      if (existing) {
        await this.db.update<ITB_TG_STATS_WHITELIST>(
          TG_STATS_WHITELIST_TABLE,
          { telegram_user_id: telegramUserId },
          { record_status: RecordStatus.ACTIVE },
        );
        step.done("reactivated");
        return;
      }
      await this.db.insert<ITB_TG_STATS_WHITELIST>(TG_STATS_WHITELIST_TABLE, {
        telegram_user_id: telegramUserId,
        added_dt: Date.now(),
        record_status: RecordStatus.ACTIVE,
      });
    });
  }

  /** Returns false when the user wasn't an active admin. */
  removeFromWhitelist(telegramUserId: number): Promise<boolean> {
    return trace.step("SERVICE", "Remove bot admin", async () => {
      const existing = await this.db.findOne<ITB_TG_STATS_WHITELIST>(
        TG_STATS_WHITELIST_TABLE,
        { telegram_user_id: telegramUserId, record_status: RecordStatus.ACTIVE },
        ["id"],
      );
      if (!existing) return false;
      await this.db.update<ITB_TG_STATS_WHITELIST>(
        TG_STATS_WHITELIST_TABLE,
        { telegram_user_id: telegramUserId },
        { record_status: WHITELIST_REMOVED_STATUS },
      );
      return true;
    });
  }
}
