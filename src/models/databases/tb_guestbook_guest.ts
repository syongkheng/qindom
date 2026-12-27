import type { RecordStatus } from "../../constants/RecordStatus.js";

export interface ITB_GUESTBOOK_GUEST {
  id?: number;
  event_id: number;
  token_hash: string;
  nickname: string;
  /** 0, but `EXTRA_TABLE_NO` for a character the owner added (no name, not a guest). */
  table_no: number;
  /** JSON of `GuestbookAvatar`. */
  avatar: string;
  /** When they agreed to the privacy policy (Unix ms) and its version; null = no consent on record. */
  consent_dt?: number | null;
  consent_version?: string | null;
  record_status?: RecordStatus;
  created_dt: number;
  updated_dt?: number | null;
}
