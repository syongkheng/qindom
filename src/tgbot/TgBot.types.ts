/**
 * `tb_tg_stats_whitelist.record_status` for a removed admin. `removeFromWhitelist` has always stored
 * "I" (not `RecordStatus.DELETED`); `addToWhitelist` reactivates any non-active row, and every read
 * filters on `RecordStatus.ACTIVE`.
 */
export const WHITELIST_REMOVED_STATUS = "I";
export type WhitelistRemovedStatus = typeof WHITELIST_REMOVED_STATUS;

// ── /img/admin/* (tb_tg_stats_whitelist) ──

export interface TgAdminDto {
  id: number;
  telegramUserId: number;
  addedAt: number;
}

export interface TgAdminBody {
  telegramUserId: number;
}

export interface TgAdminAddedDto {
  added: true;
}

export interface TgAdminRemovedDto {
  /** false when the user wasn't an active admin. */
  removed: boolean;
}
