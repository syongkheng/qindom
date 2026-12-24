import type { RecordStatus } from "../../constants/RecordStatus.js";

export interface ITB_GUESTBOOK_GUEST {
  id?: number;
  event_id: number;
  token_hash: string;
  nickname: string;
  table_no: number;
  /** JSON of `GuestbookAvatar`. */
  avatar: string;
  record_status?: RecordStatus;
  created_dt: number;
  updated_dt?: number | null;
}
