// Types of the `couple` module (Twofold). `XyzDto` = response, `XyzBody` = request body. The frontend
// (wedding-welfare `src/data/apiTypes.ts`) copies these; contract: wedding-welfare `docs/backend-contract.md`.

// ── Enums ───────────────────────────────────────────────────────────────────

export const GuestStatus = { PENDING: "pending", ATTENDING: "attending", DECLINED: "declined" } as const;
export type GuestStatus = (typeof GuestStatus)[keyof typeof GuestStatus];

export const GuestSide = { BRIDE: "bride", GROOM: "groom", BOTH: "both" } as const;
export type GuestSide = (typeof GuestSide)[keyof typeof GuestSide];

export const GuestSource = { MANUAL: "manual", IMPORT: "import", RSVP: "rsvp", WALK_IN: "walk_in" } as const;
export type GuestSource = (typeof GuestSource)[keyof typeof GuestSource];

export const DietaryTag = {
  VEGETARIAN: "vegetarian",
  VEGAN: "vegan",
  HALAL: "halal",
  NO_BEEF: "no_beef",
  NO_PORK: "no_pork",
  NO_SEAFOOD: "no_seafood",
  GLUTEN_FREE: "gluten_free",
  NUT_ALLERGY: "nut_allergy",
  OTHER: "other",
} as const;
export type DietaryTag = (typeof DietaryTag)[keyof typeof DietaryTag];

export const TableShape = { ROUND: "round", RECT: "rect" } as const;
export type TableShape = (typeof TableShape)[keyof typeof TableShape];

export const AngbaoMethod = { CASH: "cash", PAYNOW: "paynow" } as const;
export type AngbaoMethod = (typeof AngbaoMethod)[keyof typeof AngbaoMethod];

export const OrderStatus = { REQUESTED: "requested", PAID: "paid", ACTIVE: "active", CANCELLED: "cancelled" } as const;
export type OrderStatus = (typeof OrderStatus)[keyof typeof OrderStatus];

// Frontend pricing.ts ids: bigDay ↔ big_day_pass, grand ↔ grand_pass, luxury ↔ luxury_pass, customDomain ↔ custom_domain, stationery ↔ stationery_pack
export const ProductKey = {
  BIG_DAY_PASS: "big_day_pass",
  GRAND_PASS: "grand_pass",
  LUXURY_PASS: "luxury_pass",
  CUSTOM_DOMAIN: "custom_domain",
  STATIONERY_PACK: "stationery_pack",
} as const;
export type ProductKey = (typeof ProductKey)[keyof typeof ProductKey];

// ── Weddings and site ───────────────────────────────────────────────────────

export interface CoupleScheduleItemDto {
  time: string;
  title: string;
  description: string | null;
}
export interface CoupleFaqItemDto {
  question: string;
  answer: string;
}
export interface CoupleSiteContentDto {
  heroTagline: string | null;
  story: string | null;
  schedule: CoupleScheduleItemDto[];
  venueNotes: string | null;
  dressCode: string | null;
  faq: CoupleFaqItemDto[];
  rsvpNote: string | null;
  /** How to address each partner. Null when not told. */
  partnerOneTitle: CouplePartnerTitle | null;
  partnerTwoTitle: CouplePartnerTitle | null;
}
export type CouplePartnerTitle = "Mr" | "Ms";
export interface CoupleRsvpSettingsDto {
  askDietary: boolean;
  askSide: boolean;
  customQuestion: string | null;
}
export interface CoupleEntitlementsDto {
  bigDayPass: boolean;
  stationeryPack: boolean;
  customDomain: { domain: string; expiresAt: number | null } | null;
}
export interface CoupleWeddingDto {
  id: string;
  slug: string;
  partnerOneName: string;
  partnerTwoName: string;
  partnerOneNameZh: string | null;
  partnerTwoNameZh: string | null;
  eventStartAt: number | null;
  venueName: string | null;
  venueAddress: string | null;
  venueMapUrl: string | null;
  banquetNotes: string | null;
  rsvpDeadlineAt: number | null;
  maxPartySize: number;
  rsvpSettings: CoupleRsvpSettingsDto;
  theme: string;
  themeAccent: string | null;
  content: CoupleSiteContentDto;
  isPublished: boolean;
  hideFooterBadge: boolean;
  entitlements: CoupleEntitlementsDto;
  createdAt: number;
  updatedAt: number | null;
}
export interface CoupleWeddingCreateBody {
  slug: string;
  partnerOneName: string;
  partnerTwoName: string;
  partnerOneNameZh?: string | null;
  partnerTwoNameZh?: string | null;
  eventStartAt?: number | null;
  venueName?: string | null;
  venueAddress?: string | null;
  venueMapUrl?: string | null;
  banquetNotes?: string | null;
  rsvpDeadlineAt?: number | null;
  maxPartySize?: number;
  rsvpSettings?: CoupleRsvpSettingsDto;
  theme?: string;
  themeAccent?: string | null;
  content?: CoupleSiteContentDto;
}
export type CoupleWeddingUpdateBody = Partial<CoupleWeddingCreateBody> & {
  isPublished?: boolean;
  hideFooterBadge?: boolean;
};
export interface CoupleWeddingDeleteBody {
  confirmSlug: string;
}
export interface CoupleSlugAvailabilityDto {
  slug: string;
  available: boolean;
  reason: "taken" | "reserved" | "format" | null;
}
export interface CoupleDeletedDto {
  deleted: number;
}

// ── Guests ──────────────────────────────────────────────────────────────────

export interface CoupleGuestDto {
  id: string;
  inviteCode: string;
  name: string;
  partyNames: string[];
  email: string | null;
  phone: string | null;
  side: GuestSide | null;
  groupName: string | null;
  status: GuestStatus;
  invitedSeats: number;
  attendingCount: number | null;
  babyChairs: number;
  dietaryTags: DietaryTag[];
  dietaryNotes: string | null;
  customAnswer: string | null;
  message: string | null;
  source: GuestSource;
  tableId: string | null;
  respondedAt: number | null;
  rsvpCount: number;
  checkedInAt: number | null;
  checkedInCount: number | null;
  checkedInBy: string | null;
  angbaoAmountCents: number | null;
  angbaoMethod: AngbaoMethod | null;
  angbaoRecordedBy: string | null;
  angbaoRecordedAt: number | null;
  createdAt: number;
  updatedAt: number | null;
}
export interface CoupleGuestListDto {
  guests: CoupleGuestDto[];
  count: number;
}
export interface CoupleGuestBody {
  name: string;
  partyNames?: string[];
  email?: string | null;
  phone?: string | null;
  side?: GuestSide | null;
  groupName?: string | null;
  status?: GuestStatus;
  invitedSeats?: number;
  attendingCount?: number | null;
  babyChairs?: number;
  dietaryTags?: DietaryTag[];
  dietaryNotes?: string | null;
  isWalkIn?: boolean;
}
export type CoupleGuestUpdateBody = Partial<Omit<CoupleGuestBody, "isWalkIn">>;
export interface CoupleGuestImportBody {
  guests: CoupleGuestBody[];
}
export interface CoupleGuestImportDto {
  created: number;
  skipped: number;
  skippedRows: number[];
}
export interface CoupleGuestBulkDeleteBody {
  guestIds: string[];
}
export interface CoupleCountDto {
  key: string;
  parties: number;
  people: number;
}
export interface CoupleGuestSummaryDto {
  parties: { total: number; attending: number; declined: number; pending: number };
  people: { attending: number; pending: number; invited: number };
  babyChairs: number;
  responseRate: number | null;
  dietary: CoupleCountDto[];
  /** Parties that have not declined, by side: its sum can be below `parties.total`. */
  bySide: CoupleCountDto[];
  seating: { tableCount: number; totalSeats: number; seatedPeople: number; unseatedAttendingPeople: number };
  checkIn: { arrivedPeople: number; arrivedParties: number; expectedPeople: number };
}

// ── Seating ─────────────────────────────────────────────────────────────────

export interface CoupleSeatingSettingsDto {
  defaults: { capacity: number; skipNumbers: boolean };
  babyChairTakesSeat: boolean;
  stage: { x: number; y: number; w: number; h: number } | null;
}
export interface CoupleTableDto {
  id: string;
  label: string;
  name: string | null;
  shape: TableShape;
  capacity: number;
  x: number;
  y: number;
  rotation: 0 | 90;
  sortOrder: number;
}
export interface CoupleSeatingWarningDto {
  code: "over_capacity";
  tableId: string;
  seatsUsed: number;
  capacity: number;
}
export interface CoupleSeatingPlanDto {
  version: number;
  settings: CoupleSeatingSettingsDto;
  tables: CoupleTableDto[];
  assignments: Record<string, string | null>;
  warnings: CoupleSeatingWarningDto[];
}
export interface CoupleSeatingUpdateBody {
  version: number;
  settings: CoupleSeatingSettingsDto;
  tables: CoupleTableDto[];
  assignments: Record<string, string | null>;
}

// ── Analytics ───────────────────────────────────────────────────────────────

export interface CoupleAnalyticsPointDto {
  t: number;
  views: number;
  visitors: number;
  rsvps: number;
}
export interface CoupleAnalyticsDto {
  range: { from: number; to: number; days: number };
  totals: {
    views: number;
    uniqueVisitors: number;
    rsvpStarts: number;
    rsvpSubmissions: number;
    respondedGuests: number;
    rsvpRate: number | null;
  };
  series: CoupleAnalyticsPointDto[];
  devices: { size: "small" | "medium" | "large" | "unknown"; visitors: number }[];
  referrers: { source: string; visitors: number }[];
}

// ── Public site ─────────────────────────────────────────────────────────────

export interface CoupleSiteDto {
  weddingId: string;
  slug: string;
  partnerOneName: string;
  partnerTwoName: string;
  partnerOneNameZh: string | null;
  partnerTwoNameZh: string | null;
  eventStartAt: number | null;
  venueName: string | null;
  venueAddress: string | null;
  venueMapUrl: string | null;
  banquetNotes: string | null;
  theme: string;
  themeAccent: string | null;
  content: CoupleSiteContentDto;
  rsvp: { isOpen: boolean; deadlineAt: number | null; maxPartySize: number; settings: CoupleRsvpSettingsDto };
  showFooterBadge: boolean;
  checkInPasses: boolean;
}
export interface CoupleInviteDto {
  name: string;
  partyNames: string[];
  invitedSeats: number;
  status: GuestStatus;
  attendingCount: number | null;
  babyChairs: number;
  dietaryTags: DietaryTag[];
}
export interface CoupleRsvpBody {
  inviteCode?: string | null;
  name: string;
  phone?: string | null;
  email?: string | null;
  attending: boolean;
  attendingCount?: number;
  babyChairs?: number;
  partyNames?: string[];
  dietaryTags?: DietaryTag[];
  dietaryNotes?: string | null;
  side?: GuestSide | null;
  customAnswer?: string | null;
  message?: string | null;
  /** Honeypot: when filled, the answer looks normal and nothing is stored. */
  website?: string;
}
export interface CoupleRsvpSubmittedDto {
  received: true;
  status: GuestStatus;
  attendingCount: number | null;
  passCode: string | null;
}
export interface CouplePassDto {
  name: string;
  attendingCount: number;
  tableLabel: string | null;
  tableName: string | null;
  eventStartAt: number | null;
  venueName: string | null;
  code: string;
}

// ── Usher stations, check-in, angbao (Big Day Pass) ─────────────────────────

export interface CoupleStationDto {
  id: string;
  name: string;
  canRecordAngbao: boolean;
  tokenHint: string;
  lastUsedAt: number | null;
  createdAt: number;
}
/** `token` is shown ONCE (create / rotate); the station link is `<appHost>/station/<token>`. */
export interface CoupleStationCreatedDto extends CoupleStationDto {
  token: string;
}
export interface CoupleStationBody {
  name: string;
  canRecordAngbao?: boolean;
}
export interface CoupleCheckInBody {
  checkedIn: boolean;
  count?: number;
}
export interface CoupleAngbaoBody {
  amountCents: number | null;
  method?: AngbaoMethod | null;
}
export interface CoupleAngbaoCountedBody {
  bride?: number | null;
  groom?: number | null;
  both?: number | null;
}
export interface CoupleReconciliationDto {
  totalRecordedCents: number;
  envelopes: number;
  /** Total recorded ÷ envelopes (one envelope per party), not per person. */
  averagePerGuestCents: number | null;
  checkedInWithoutAngbao: number;
  bySide: {
    key: string;
    recordedCents: number;
    countedCents: number | null;
    differenceCents: number | null;
    envelopes: number;
  }[];
  byTable: { tableId: string | null; label: string | null; recordedCents: number; envelopes: number }[];
}
export interface StationSessionDto {
  stationName: string;
  canRecordAngbao: boolean;
  partnerOneName: string;
  partnerTwoName: string;
  eventStartAt: number | null;
}
export interface StationGuestDto {
  id: string;
  name: string;
  partyNames: string[];
  side: GuestSide | null;
  status: GuestStatus;
  expectedCount: number;
  babyChairs: number;
  tableLabel: string | null;
  tableName: string | null;
  checkedInAt: number | null;
  checkedInCount: number | null;
  angbaoRecorded: boolean;
}
export interface StationGuestListDto {
  guests: StationGuestDto[];
  arrivedPeople: number;
  expectedPeople: number;
  partiesToGo: number;
}
export interface StationWalkInBody {
  name: string;
  count: number;
  side?: GuestSide | null;
}

// ── Orders and interest ─────────────────────────────────────────────────────

export interface CoupleOrderBody {
  product: ProductKey;
  domain?: string | null;
  note?: string | null;
}
export interface CoupleOrderDto {
  id: string;
  product: ProductKey;
  amountCents: number;
  currency: "SGD";
  status: OrderStatus;
  domain: string | null;
  note: string | null;
  paymentReference: string;
  createdAt: number;
  paidAt: number | null;
  activatedAt: number | null;
  cancelledAt: number | null;
  expiresAt: number | null;
}
export interface CoupleInterestBody {
  email: string;
  product: ProductKey;
  source?: string | null;
  weddingId?: string | null;
  website?: string;
}
export interface CoupleInterestDto {
  registered: true;
}

// ── Owner admin ─────────────────────────────────────────────────────────────

export interface CoupleAdminOrderDto extends CoupleOrderDto {
  weddingSlug: string;
  partnerNames: string;
  accountEmail: string | null;
}
export interface CoupleOrderStatusBody {
  status: "paid" | "active" | "cancelled";
  expiresAt?: number | null;
}
export interface CoupleAdminOrderCreateBody {
  weddingSlug: string;
  product: ProductKey;
  domain?: string | null;
  note?: string | null;
}
export interface CoupleAdminInterestDto {
  email: string;
  product: ProductKey;
  source: string | null;
  weddingSlug: string | null;
  createdAt: number;
  notifiedAt: number | null;
}
export interface CoupleAdminInterestNotifiedBody {
  product: ProductKey;
}
export interface CoupleUpdatedDto {
  updated: number;
}
