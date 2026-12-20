import type { RecordStatus } from "../../constants/RecordStatus.js";

/** The generated `interest_active` column is not mapped. */
export interface ITB_COUPLE_INTEREST {
  id?: number;
  email: string;
  product: string; // ProductKey
  source: string | null;
  wedding_id: number | null;
  notified_dt: number | null;
  record_status: RecordStatus;
  created_dt: number;
  updated_dt: number | null;
}
