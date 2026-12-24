import crypto from "crypto";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { ITB_COUPLE_WEDDING } from "../models/databases/tb_couple_wedding.js";
import { ITB_COUPLE_ORDER } from "../models/databases/tb_couple_order.js";
import { ITB_COUPLE_GUEST } from "../models/databases/tb_couple_guest.js";
import { ITB_COUPLE_TABLE } from "../models/databases/tb_couple_table.js";
import { ITB_COUPLE_STATION } from "../models/databases/tb_couple_station.js";
import {
  COUPLE_GUEST_TABLE,
  COUPLE_ORDER_TABLE,
  COUPLE_STATION_TABLE,
  COUPLE_TABLE_TABLE,
  COUPLE_WEDDING_TABLE,
  DEFAULT_MAX_PARTY_SIZE,
  DELETED_MARK,
} from "./Couple.constants.js";
import {
  CoupleDeletedDto,
  CoupleEntitlementsDto,
  CoupleSiteDto,
  CoupleSlugAvailabilityDto,
  CoupleWeddingCreateBody,
  CoupleWeddingDto,
  CoupleWeddingUpdateBody,
  OrderStatus,
  ProductKey,
} from "./Couple.types.js";
import {
  DEFAULT_SITE_CONTENT,
  ANONYMOUS_GUEST,
  activeRow,
  anonymousSlug,
  duplicateKeyName,
  parseRsvpSettings,
  parseSiteContent,
  toBool,
  toNumberOrNull,
} from "./Couple.utilities.js";
import { DEFAULT_RSVP_SETTINGS, slugProblem } from "./Couple.validator.js";

const SLUG_KEY = "uq_couple_wedding_slug_active";
const USER_KEY = "uq_couple_wedding_user_active";
const DEFAULT_THEME = "hongbao";
const ENTITLEMENT_COLUMNS = ["product", "status", "domain", "expires_dt"] as const;
const OPEN_ORDER_STATUSES: string[] = [OrderStatus.REQUESTED, OrderStatus.PAID];

type EntitlementOrder = Pick<ITB_COUPLE_ORDER, (typeof ENTITLEMENT_COLUMNS)[number]>;

const PASS_PRODUCTS: readonly string[] = [ProductKey.BIG_DAY_PASS, ProductKey.GRAND_PASS, ProductKey.LUXURY_PASS];

/** Active, unexpired orders → what the wedding has unlocked. Exported pure for tests. */
export function entitlementsFromOrders(orders: EntitlementOrder[], now: number): CoupleEntitlementsDto {
  const live = orders.filter(
    (o) => o.status === OrderStatus.ACTIVE && (o.expires_dt === null || Number(o.expires_dt) > now),
  );
  const domainOrder = live.find((o) => o.product === ProductKey.CUSTOM_DOMAIN && o.domain);
  // Every paid tier unlocks the big-day tools and stationery; the higher ones add services done by hand.
  const hasPass = live.some((o) => PASS_PRODUCTS.includes(o.product));
  return {
    bigDayPass: hasPass,
    stationeryPack: hasPass || live.some((o) => o.product === ProductKey.STATIONERY_PACK),
    customDomain: domainOrder
      ? { domain: domainOrder.domain as string, expiresAt: toNumberOrNull(domainOrder.expires_dt) }
      : null,
  };
}

/** The site is open for RSVPs while published and before the deadline (or the event, or forever). */
export function isRsvpOpen(wedding: ITB_COUPLE_WEDDING, now: number): boolean {
  if (!toBool(wedding.is_published)) return false;
  const closesAt = wedding.rsvp_deadline_dt ?? wedding.event_start_dt;
  return closesAt === null || now < Number(closesAt);
}

export function toWeddingDto(row: ITB_COUPLE_WEDDING, entitlements: CoupleEntitlementsDto): CoupleWeddingDto {
  return {
    id: row.uuid,
    slug: row.slug,
    partnerOneName: row.partner_one_name,
    partnerTwoName: row.partner_two_name,
    partnerOneNameZh: row.partner_one_name_zh,
    partnerTwoNameZh: row.partner_two_name_zh,
    eventStartAt: toNumberOrNull(row.event_start_dt),
    venueName: row.venue_name,
    venueAddress: row.venue_address,
    venueMapUrl: row.venue_map_url,
    banquetNotes: row.banquet_notes,
    rsvpDeadlineAt: toNumberOrNull(row.rsvp_deadline_dt),
    maxPartySize: row.max_party_size,
    rsvpSettings: parseRsvpSettings(row.rsvp_settings),
    theme: row.theme,
    themeAccent: row.theme_accent,
    content: parseSiteContent(row.site_content),
    isPublished: toBool(row.is_published),
    hideFooterBadge: toBool(row.hide_footer_badge) && entitlements.bigDayPass,
    entitlements,
    createdAt: Number(row.created_dt),
    updatedAt: toNumberOrNull(row.updated_dt),
  };
}

export function toSiteDto(row: ITB_COUPLE_WEDDING, entitlements: CoupleEntitlementsDto, now: number): CoupleSiteDto {
  return {
    weddingId: row.uuid,
    slug: row.slug,
    partnerOneName: row.partner_one_name,
    partnerTwoName: row.partner_two_name,
    partnerOneNameZh: row.partner_one_name_zh,
    partnerTwoNameZh: row.partner_two_name_zh,
    eventStartAt: toNumberOrNull(row.event_start_dt),
    venueName: row.venue_name,
    venueAddress: row.venue_address,
    venueMapUrl: row.venue_map_url,
    banquetNotes: row.banquet_notes,
    theme: row.theme,
    themeAccent: row.theme_accent,
    content: parseSiteContent(row.site_content),
    rsvp: {
      isOpen: isRsvpOpen(row, now),
      deadlineAt: toNumberOrNull(row.rsvp_deadline_dt),
      maxPartySize: row.max_party_size,
      settings: parseRsvpSettings(row.rsvp_settings),
    },
    showFooterBadge: !(toBool(row.hide_footer_badge) && entitlements.bigDayPass),
    checkInPasses: entitlements.bigDayPass,
  };
}

/** Weddings, the site content, slugs and entitlements. Owns `tb_couple_wedding`. */
export class CoupleWeddingService {
  constructor(
    private db: KnexSqlUtilities,
    private now: () => number = Date.now,
  ) {}

  /** The caller's active wedding by public id. Missing, deleted or someone else's → one 404. */
  async loadOwned(userId: number, weddingUuid: string): Promise<ITB_COUPLE_WEDDING> {
    const row = await this.db.findOne<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, {
      uuid: weddingUuid,
      user_id: userId,
      record_status: RecordStatus.ACTIVE,
    });
    if (!row) throw new Exceptions.NotFound("Wedding not found");
    return row;
  }

  /** Re-reads one wedding by internal id (after a write, to get the stored values). */
  async reload(id: number | undefined): Promise<ITB_COUPLE_WEDDING> {
    const row = await this.db.findOne<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, activeRow(id));
    if (!row) throw new Exceptions.NotFound("Wedding not found");
    return row;
  }

  async entitlements(weddingId: number | undefined): Promise<CoupleEntitlementsDto> {
    const orders: EntitlementOrder[] = await this.db.find<ITB_COUPLE_ORDER>(
      COUPLE_ORDER_TABLE,
      { wedding_id: weddingId, status: OrderStatus.ACTIVE, record_status: RecordStatus.ACTIVE },
      { columns: ENTITLEMENT_COLUMNS },
    );
    return entitlementsFromOrders(orders, this.now());
  }

  /** Throws 403 `feature_locked` unless the wedding has a live Big Day Pass. */
  async requireBigDayPass(weddingId: number | undefined): Promise<void> {
    if (!(await this.entitlements(weddingId)).bigDayPass) throw new Exceptions.FeatureLocked();
  }

  async list(userId: number): Promise<CoupleWeddingDto[]> {
    const rows = await this.db.find<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, {
      user_id: userId,
      record_status: RecordStatus.ACTIVE,
    });
    return Promise.all(rows.map(async (row) => toWeddingDto(row, await this.entitlements(row.id))));
  }

  async get(userId: number, weddingUuid: string): Promise<CoupleWeddingDto> {
    const row = await this.loadOwned(userId, weddingUuid);
    return toWeddingDto(row, await this.entitlements(row.id));
  }

  /** `reason` is why a slug can't be used; "taken" is checked against active weddings only. */
  async slugAvailability(rawSlug: string): Promise<CoupleSlugAvailabilityDto> {
    const slug = rawSlug.trim().toLowerCase();
    const problem = slugProblem(slug);
    if (problem) return { slug, available: false, reason: problem };
    const taken = await this.db.findOne<ITB_COUPLE_WEDDING>(
      COUPLE_WEDDING_TABLE,
      { slug, record_status: RecordStatus.ACTIVE },
      ["id"],
    );
    return { slug, available: !taken, reason: taken ? "taken" : null };
  }

  async create(userId: number, body: CoupleWeddingCreateBody): Promise<CoupleWeddingDto> {
    // One active wedding per account (also enforced by uq_couple_wedding_user_active).
    const existing = await this.db.count<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, {
      user_id: userId,
      record_status: RecordStatus.ACTIVE,
    });
    if (existing > 0) throw new Exceptions.InvalidRequest("weddings", "limit");
    await this.assertSlugFree(body.slug);

    const now = this.now();
    let row: ITB_COUPLE_WEDDING;
    try {
      row = await this.db.insert<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, {
        uuid: crypto.randomUUID(),
        user_id: userId,
        slug: body.slug,
        partner_one_name: body.partnerOneName,
        partner_two_name: body.partnerTwoName,
        partner_one_name_zh: body.partnerOneNameZh ?? null,
        partner_two_name_zh: body.partnerTwoNameZh ?? null,
        event_start_dt: body.eventStartAt ?? null,
        venue_name: body.venueName ?? null,
        venue_address: body.venueAddress ?? null,
        venue_map_url: body.venueMapUrl ?? null,
        banquet_notes: body.banquetNotes ?? null,
        rsvp_deadline_dt: body.rsvpDeadlineAt ?? null,
        max_party_size: body.maxPartySize ?? DEFAULT_MAX_PARTY_SIZE,
        rsvp_settings: JSON.stringify(body.rsvpSettings ?? DEFAULT_RSVP_SETTINGS),
        theme: body.theme ?? DEFAULT_THEME,
        theme_accent: body.themeAccent ?? null,
        site_content: JSON.stringify(body.content ?? DEFAULT_SITE_CONTENT),
        is_published: 0,
        hide_footer_badge: 0,
        record_status: RecordStatus.ACTIVE,
        created_dt: now,
      });
    } catch (err) {
      // Two racing requests: the unique keys are the final word.
      const key = duplicateKeyName(err);
      if (key === SLUG_KEY) throw new Exceptions.SlugTaken();
      if (key === USER_KEY) throw new Exceptions.InvalidRequest("weddings", "limit");
      throw err;
    }
    return toWeddingDto(row, await this.entitlements(row.id));
  }

  async update(userId: number, weddingUuid: string, body: CoupleWeddingUpdateBody): Promise<CoupleWeddingDto> {
    const row = await this.loadOwned(userId, weddingUuid);
    const columns: Partial<ITB_COUPLE_WEDDING> = {};

    if (body.slug !== undefined && body.slug !== row.slug) {
      await this.assertSlugFree(body.slug);
      columns.slug = body.slug;
    }
    if (body.partnerOneName !== undefined) columns.partner_one_name = body.partnerOneName;
    if (body.partnerTwoName !== undefined) columns.partner_two_name = body.partnerTwoName;
    if (body.partnerOneNameZh !== undefined) columns.partner_one_name_zh = body.partnerOneNameZh;
    if (body.partnerTwoNameZh !== undefined) columns.partner_two_name_zh = body.partnerTwoNameZh;
    if (body.eventStartAt !== undefined) columns.event_start_dt = body.eventStartAt;
    if (body.venueName !== undefined) columns.venue_name = body.venueName;
    if (body.venueAddress !== undefined) columns.venue_address = body.venueAddress;
    if (body.venueMapUrl !== undefined) columns.venue_map_url = body.venueMapUrl;
    if (body.banquetNotes !== undefined) columns.banquet_notes = body.banquetNotes;
    if (body.rsvpDeadlineAt !== undefined) columns.rsvp_deadline_dt = body.rsvpDeadlineAt;
    if (body.maxPartySize !== undefined) columns.max_party_size = body.maxPartySize;
    if (body.rsvpSettings !== undefined) columns.rsvp_settings = JSON.stringify(body.rsvpSettings);
    if (body.theme !== undefined) columns.theme = body.theme;
    if (body.themeAccent !== undefined) columns.theme_accent = body.themeAccent;
    if (body.content !== undefined) columns.site_content = JSON.stringify(body.content);
    if (body.isPublished !== undefined) columns.is_published = body.isPublished ? 1 : 0;
    if (body.hideFooterBadge !== undefined) columns.hide_footer_badge = body.hideFooterBadge ? 1 : 0;

    // Publishing needs a date and a venue (after merging with what is stored).
    if (columns.is_published === 1) {
      const eventStart = columns.event_start_dt !== undefined ? columns.event_start_dt : row.event_start_dt;
      const venueName = columns.venue_name !== undefined ? columns.venue_name : row.venue_name;
      if (eventStart === null || venueName === null) throw new Exceptions.InvalidRequest("isPublished", "mandatory");
    }

    if (Object.keys(columns).length > 0) {
      try {
        await this.db.update<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, activeRow(row.id), {
          ...columns,
          updated_dt: this.now(),
        });
      } catch (err) {
        if (duplicateKeyName(err) === SLUG_KEY) throw new Exceptions.SlugTaken();
        throw err;
      }
    }
    const fresh = await this.reload(row.id);
    return toWeddingDto(fresh, await this.entitlements(fresh.id));
  }

  /**
   * Deletes the wedding, its tables, guests and stations (soft); open orders are cancelled. Every
   * value that names a person (the couple, guests, ushers, table names, venue, domain, site text) is
   * overwritten as it goes, so what stays is counts, dates and public ids that lead to nobody.
   * No transaction helper exists (G8): the wedding row goes last, so a failure part-way leaves a
   * retryable wedding.
   */
  async delete(userId: number, weddingUuid: string, confirmSlug: string): Promise<CoupleDeletedDto> {
    const row = await this.loadOwned(userId, weddingUuid);
    if (confirmSlug.trim().toLowerCase() !== row.slug) throw new Exceptions.InvalidRequest("confirmSlug", "format");

    const now = this.now();
    const gone = { record_status: RecordStatus.DELETED, updated_dt: now };
    const scope = { wedding_id: row.id, record_status: RecordStatus.ACTIVE };
    const everyRow = { wedding_id: row.id };
    // Guests and tables deleted earlier are wiped too; a guest deleted on its own already is.
    await this.db.update<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, scope, { ...gone, table_id: null });
    await this.db.update<ITB_COUPLE_GUEST>(COUPLE_GUEST_TABLE, everyRow, ANONYMOUS_GUEST);
    await this.db.update<ITB_COUPLE_TABLE>(COUPLE_TABLE_TABLE, scope, gone);
    await this.db.update<ITB_COUPLE_TABLE>(COUPLE_TABLE_TABLE, everyRow, { name: null });
    await this.db.update<ITB_COUPLE_STATION>(COUPLE_STATION_TABLE, scope, { ...gone, revoked_dt: now });
    await this.db.update<ITB_COUPLE_STATION>(COUPLE_STATION_TABLE, everyRow, { name: DELETED_MARK });
    for (const status of OPEN_ORDER_STATUSES) {
      await this.db.update<ITB_COUPLE_ORDER>(
        COUPLE_ORDER_TABLE,
        { ...scope, status },
        { status: OrderStatus.CANCELLED, cancelled_dt: now, updated_dt: now },
      );
    }
    // Orders stay as the payment record (product, amount, PayNow reference); the domain and note go.
    await this.db.update<ITB_COUPLE_ORDER>(COUPLE_ORDER_TABLE, everyRow, { domain: null, note: null });
    await this.db.update<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, activeRow(row.id), {
      ...gone,
      seating_version: row.seating_version + 1,
      slug: anonymousSlug(row.uuid),
      partner_one_name: DELETED_MARK,
      partner_two_name: DELETED_MARK,
      partner_one_name_zh: null,
      partner_two_name_zh: null,
      venue_name: null,
      venue_address: null,
      venue_map_url: null,
      banquet_notes: null,
      rsvp_settings: "{}",
      site_content: JSON.stringify(DEFAULT_SITE_CONTENT),
      angbao_counted: "{}",
      custom_domain: null,
    });
    return { deleted: 1 };
  }

  /** Dashboard preview: the public shape, published or not. */
  async sitePreview(userId: number, weddingUuid: string): Promise<CoupleSiteDto> {
    const row = await this.loadOwned(userId, weddingUuid);
    return toSiteDto(row, await this.entitlements(row.id), this.now());
  }

  /** Public read by slug. Unknown, deleted or unpublished → the same 404. */
  async loadPublished(slug: string | null): Promise<ITB_COUPLE_WEDDING> {
    if (!slug) throw new Exceptions.NotFound("Site not found");
    const row = await this.db.findOne<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, {
      slug,
      is_published: 1,
      record_status: RecordStatus.ACTIVE,
    });
    if (!row) throw new Exceptions.NotFound("Site not found");
    return row;
  }

  /** The public id of the active wedding at `slug` (published or not), for log lines; null when none. */
  async publicIdBySlug(slug: string | null): Promise<string | null> {
    if (!slug) return null;
    const row = await this.db.findOne<ITB_COUPLE_WEDDING>(
      COUPLE_WEDDING_TABLE,
      { slug, record_status: RecordStatus.ACTIVE },
      ["uuid"],
    );
    return row?.uuid ?? null;
  }

  async publicSite(slug: string | null): Promise<CoupleSiteDto> {
    const row = await this.loadPublished(slug);
    return toSiteDto(row, await this.entitlements(row.id), this.now());
  }

  /** Public read by an activated custom domain (a lapsed domain 404s). */
  async publicSiteByDomain(host: string | null): Promise<CoupleSiteDto> {
    if (!host) throw new Exceptions.NotFound("Site not found");
    const row = await this.db.findOne<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, {
      custom_domain: host,
      is_published: 1,
      record_status: RecordStatus.ACTIVE,
    });
    if (!row) throw new Exceptions.NotFound("Site not found");
    const entitlements = await this.entitlements(row.id);
    if (entitlements.customDomain?.domain !== host) throw new Exceptions.NotFound("Site not found");
    return toSiteDto(row, entitlements, this.now());
  }

  /** Seating changed outside a plan save (a guest declined or was removed): clients holding an older plan must reload. */
  async bumpSeatingVersion(weddingId: number | undefined): Promise<void> {
    await this.db.raw(
      `UPDATE ${COUPLE_WEDDING_TABLE} SET seating_version = seating_version + 1, updated_dt = ? WHERE id = ? AND record_status = ?`,
      [this.now(), weddingId, RecordStatus.ACTIVE],
    );
  }

  private async assertSlugFree(slug: string): Promise<void> {
    const taken = await this.db.findOne<ITB_COUPLE_WEDDING>(
      COUPLE_WEDDING_TABLE,
      { slug, record_status: RecordStatus.ACTIVE },
      ["id"],
    );
    if (taken) throw new Exceptions.SlugTaken();
  }
}
