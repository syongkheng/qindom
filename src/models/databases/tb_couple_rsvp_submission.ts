/** Append-only (no `record_status`): one row per public RSVP, no personal data. */
export interface ITB_COUPLE_RSVP_SUBMISSION {
  id?: number;
  wedding_id: number;
  guest_id: number;
  attending: number; // 0 | 1
  attending_count: number | null;
  was_update: number; // 0 | 1
  created_dt: number;
}
