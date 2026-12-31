/**
 * `tb_telegram_admin.record_status` for a removed admin. `removeFromWhitelist` has always stored
 * "I" (not `RecordStatus.DELETED`); `addToWhitelist` reactivates any non-active row, and every read
 * filters on `RecordStatus.ACTIVE`.
 */
export const WHITELIST_REMOVED_STATUS = "I";
export type WhitelistRemovedStatus = typeof WHITELIST_REMOVED_STATUS;

// ── /img/admin/* (tb_telegram_admin) ──

/** Named by the Telegram user id: the table's auto-increment id is never sent out. */
export interface TgAdminDto {
  telegramUserId: number;
  addedAt: number;
  /** Has sent the bot /start, so there is a chat to send to. */
  hasStarted: boolean;
  /** Gets crash alerts, contact-form messages and wedding visit notices (once they have sent /start). */
  receivesAlerts: boolean;
}

export interface TgAdminBody {
  telegramUserId: number;
}

export interface TgAdminAlertsBody extends TgAdminBody {
  receivesAlerts: boolean;
}

export interface TgAdminUpdatedDto {
  updated: true;
}

export interface TgAdminAddedDto {
  added: true;
}

export interface TgAdminRemovedDto {
  /** false when the user wasn't an active admin. */
  removed: boolean;
}
