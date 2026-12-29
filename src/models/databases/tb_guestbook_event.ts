import type { RecordStatus } from "../../constants/RecordStatus.js";

export interface ITB_GUESTBOOK_EVENT {
  id?: number;
  /** The creator: with the couple (`couple_email`), the only accounts that reach it. */
  user_id: number;
  title: string;
  /** Lower case. The account whose verified email this is may manage the guestbook and read the secret notes. */
  couple_email: string;
  /** When the creator agreed to the privacy policy (Unix ms), and its version. */
  consent_dt: number;
  consent_version: string;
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
