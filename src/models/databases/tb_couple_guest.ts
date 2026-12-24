import type { RecordStatus } from "../../constants/RecordStatus.js";

/** The generated `phone_active` column is not mapped. */
export interface ITB_COUPLE_GUEST {
  id?: number;
  uuid: string;
  wedding_id: number;
  invite_code: string;
  name: string;
  party_names: string; // JSON string[]
  email: string | null;
  phone: string | null; // normalised, see normalisePhone
  side: string | null; // GuestSide
  group_name: string | null;
  status: string; // GuestStatus
  invited_seats: number;
  attending_count: number | null;
  baby_chairs: number;
  dietary_tags: string; // JSON DietaryTag[]
  dietary_notes: string | null;
  custom_answer: string | null;
  message: string | null;
  source: string; // GuestSource
  table_id: number | null;
  responded_dt: number | null;
  checked_in_dt: number | null;
  checked_in_count: number | null;
  checked_in_by: string | null;
  angbao_amount_cents: number | null;
  angbao_method: string | null; // AngbaoMethod
  angbao_recorded_by: string | null;
  angbao_recorded_dt: number | null;
  record_status: RecordStatus;
  created_dt: number;
  updated_dt: number | null;
}
