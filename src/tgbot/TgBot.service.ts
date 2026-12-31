import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { ITB_TELEGRAM_ADMIN } from "../models/databases/tb_telegram_admin.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { Time } from "../constants/Time.js";
import { TgAdminDto, WHITELIST_REMOVED_STATUS } from "./TgBot.types.js";

const TELEGRAM_ADMIN_TABLE = "tb_telegram_admin";
const ADMIN_COLUMNS = ["telegram_user_id", "added_dt", "receives_alerts", "telegram_chat_id"] as const;
const ADMIN_NOT_FOUND = "Admin not found";
/** `tb_telegram_admin.receives_alerts`. */
const TICKED = 1;
const UNTICKED = 0;
const ALERT_CHATS_TTL_MS = 30 * Time.SECOND_MS;

type TgAdminRow = Pick<ITB_TELEGRAM_ADMIN, (typeof ADMIN_COLUMNS)[number]>;

export function toTgAdminDto(row: TgAdminRow): TgAdminDto {
  return {
    telegramUserId: row.telegram_user_id,
    addedAt: row.added_dt,
    hasStarted: row.telegram_chat_id != null,
    receivesAlerts: !!row.receives_alerts,
  };
}

/** Shared by every sender; a change to the admins clears it, so it applies at once. */
let alertChatsCache: { value: number[]; expiresAt: number } | null = null;

export function clearAlertChatCache(): void {
  alertChatsCache = null;
}

/**
 * Owns `tb_telegram_admin`: who may use the bot, and who receives the server's messages (crash alerts,
 * contact-form messages, wedding visit notices).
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

  /** The chats every message goes to: active admins who are ticked and have started the bot. */
  async listAlertChatIdsCached(): Promise<number[]> {
    if (alertChatsCache && alertChatsCache.expiresAt > Date.now()) return alertChatsCache.value;
    const rows = await this.db.find<ITB_TELEGRAM_ADMIN>(
      TELEGRAM_ADMIN_TABLE,
      { record_status: RecordStatus.ACTIVE, receives_alerts: TICKED },
      {
        orderBy: "added_dt",
        columns: ["telegram_chat_id"],
        extraWhere: (query) => query.whereNotNull("telegram_chat_id"),
      },
    );
    const value = rows.map((row) => row.telegram_chat_id!);
    alertChatsCache = { value, expiresAt: Date.now() + ALERT_CHATS_TTL_MS };
    return value;
  }

  /** Ticks or unticks an active admin as a recipient; anyone else → 404. */
  async setReceivesAlerts(telegramUserId: number, receivesAlerts: boolean): Promise<void> {
    const admin = { telegram_user_id: telegramUserId, record_status: RecordStatus.ACTIVE };
    const existing = await this.db.findOne<ITB_TELEGRAM_ADMIN>(TELEGRAM_ADMIN_TABLE, admin, ["id"]);
    if (!existing) throw new Exceptions.NotFound(ADMIN_NOT_FOUND);
    await this.db.update<ITB_TELEGRAM_ADMIN>(TELEGRAM_ADMIN_TABLE, admin, {
      receives_alerts: receivesAlerts ? TICKED : UNTICKED,
    });
    clearAlertChatCache();
  }

  /** Remembers the admin's private chat with the bot (set on /start), so messages can be sent to it. */
  async storeAdminChatId(telegramUserId: number, chatId: number): Promise<void> {
    await this.db.update<ITB_TELEGRAM_ADMIN>(
      TELEGRAM_ADMIN_TABLE,
      { telegram_user_id: telegramUserId, record_status: RecordStatus.ACTIVE },
      { telegram_chat_id: chatId },
    );
    clearAlertChatCache();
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
      // unticked too, so adding them again doesn't quietly make them a recipient
      { record_status: WHITELIST_REMOVED_STATUS, receives_alerts: UNTICKED },
    );
    clearAlertChatCache();
    return true;
  }
}
