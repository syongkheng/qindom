import type { RecordStatus } from "../../constants/RecordStatus.js";

export interface ITB_COUPLE_STATION {
  id?: number;
  uuid: string;
  wedding_id: number;
  name: string;
  token_hash: string; // sha256 hex of the token
  token_hint: string; // last 4 characters of the token
  can_record_angbao: number; // 0 | 1
  last_used_dt: number | null;
  revoked_dt: number | null;
  record_status: RecordStatus;
  created_dt: number;
  updated_dt: number | null;
}
