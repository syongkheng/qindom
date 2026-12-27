import type { RecordStatus } from "../../constants/RecordStatus.js";

export interface ITB_GUESTBOOK_EVENT {
  id?: number;
  /** The owner. Every owner query is scoped to it. */
  user_id: number;
  title: string;
  table_count: number;
  /** TINYINT 0/1. */
  is_open: number;
  is_paused: number;
  join_token: string;
  wall_key: string;
  /** JSON list of message choices (`GuestbookWish[]`); NULL = the standard ones. */
  wishes?: string | null;
  record_status?: RecordStatus;
  created_dt: number;
  updated_dt?: number | null;
}
