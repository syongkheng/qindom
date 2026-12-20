import type { RecordStatus } from "../../constants/RecordStatus.js";

export interface ITB_COUPLE_ORDER {
  id?: number;
  uuid: string;
  wedding_id: number;
  user_id: number;
  product: string; // ProductKey
  amount_cents: number;
  currency: string;
  status: string; // OrderStatus
  domain: string | null;
  note: string | null;
  payment_reference: string;
  paid_dt: number | null;
  activated_dt: number | null;
  cancelled_dt: number | null;
  expires_dt: number | null;
  updated_by: string | null;
  record_status: RecordStatus;
  created_dt: number;
  updated_dt: number | null;
}
