import type { RecordStatus } from "../../constants/RecordStatus.js";

export interface ITB_COUPLE_TABLE {
  id?: number;
  uuid: string;
  wedding_id: number;
  label: string;
  name: string | null;
  shape: string; // TableShape
  capacity: number;
  pos_x: number;
  pos_y: number;
  rotation: number; // 0 | 90
  sort_order: number;
  record_status: RecordStatus;
  created_dt: number;
  updated_dt: number | null;
}
