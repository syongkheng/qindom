import type { RecordStatus } from "../../constants/RecordStatus.js";
import type { GuestbookPlayed } from "../../guestbook/Guestbook.types.js";

export interface ITB_GUESTBOOK_MOMENT {
  id?: number;
  event_id: number;
  cue: GuestbookPlayed;
  /** Who caught the bouquet; NULL otherwise. */
  catcher_guest_id: number | null;
  record_status?: RecordStatus;
  /** When it was played, which may be before it was reported. */
  created_dt: number;
  /** When a screen reported it: what the day's cap counts. */
  reported_dt: number;
}
