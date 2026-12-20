import type { RecordStatus } from "../../constants/RecordStatus.js";

/** Generated columns (`user_active`, `slug_active`, `custom_domain_active`) are not mapped. */
export interface ITB_COUPLE_WEDDING {
  id?: number;
  uuid: string;
  user_id: number;
  slug: string;
  partner_one_name: string;
  partner_two_name: string;
  partner_one_name_zh: string | null;
  partner_two_name_zh: string | null;
  event_start_dt: number | null;
  venue_name: string | null;
  venue_address: string | null;
  venue_map_url: string | null;
  banquet_notes: string | null;
  rsvp_deadline_dt: number | null;
  max_party_size: number;
  rsvp_settings: string; // JSON CoupleRsvpSettingsDto
  theme: string;
  theme_accent: string | null;
  site_content: string; // JSON CoupleSiteContentDto
  is_published: number; // 0 | 1
  hide_footer_badge: number; // 0 | 1
  seating_version: number;
  seating_settings: string; // JSON CoupleSeatingSettingsDto
  angbao_counted: string; // JSON { bride?, groom?, both? } cents
  custom_domain: string | null;
  purged_dt: number | null;
  record_status: RecordStatus;
  created_dt: number;
  updated_dt: number | null;
}
