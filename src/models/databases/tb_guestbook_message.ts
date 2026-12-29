import type { RecordStatus } from "../../constants/RecordStatus.js";

export interface ITB_GUESTBOOK_MESSAGE {
  id?: number;
  event_id: number;
  guest_id: number;
  public_text: string | null;
  /** For the couple only, sealed (`Guestbook.notes.ts`): never selected by a public, wall or socket query. */
  private_text: string | null;
  /** TINYINT 0/1. */
  is_hidden: number;
  record_status?: RecordStatus;
  created_dt: number;
  updated_dt?: number | null;
}
