import crypto from "crypto";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { DEFAULT_CURRENCY } from "../constants/Locale.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { logger } from "../utils/logging/Logger.js";
import { TelegramLogSubscriptionService } from "../utils/logging/TelegramLogSubscriptionService.js";
import { escapeTelegramHtml, getTelegramBotToken, sendTelegramHtml } from "../utils/TelegramUtilities.js";
import { ITB_COUPLE_INTEREST } from "../models/databases/tb_couple_interest.js";
import { ITB_COUPLE_ORDER } from "../models/databases/tb_couple_order.js";
import { ITB_COUPLE_WEDDING } from "../models/databases/tb_couple_wedding.js";
import {
  CODE_GENERATION_ATTEMPTS,
  COUPLE_INTEREST_TABLE,
  COUPLE_ORDER_TABLE,
  COUPLE_WEDDING_TABLE,
  CUSTOM_DOMAIN_TERM_MS,
  MAX_ORDERS_PER_WEDDING,
  ORDER_PRICE_CENTS,
  PAYMENT_REFERENCE_LENGTH,
  PAYMENT_REFERENCE_PREFIX,
} from "./Couple.constants.js";
import {
  CoupleAdminInterestDto,
  CoupleAdminOrderCreateBody,
  CoupleAdminOrderDto,
  CoupleInterestBody,
  CoupleInterestDto,
  CoupleOrderBody,
  CoupleOrderDto,
  CoupleOrderStatusBody,
  CoupleUpdatedDto,
  OrderStatus,
  ProductKey,
} from "./Couple.types.js";
import { activeRow, affectedRows, duplicateKeyName, randomCode, toNumberOrNull } from "./Couple.utilities.js";
import { CoupleWeddingService } from "./CoupleWedding.service.js";

const LOG_LABEL = "CoupleOrderService";
const INTEREST_KEY = "uq_couple_interest_active";
const REFERENCE_KEY = "uq_couple_order_payment_reference";
const OPEN_STATUSES: string[] = [OrderStatus.REQUESTED, OrderStatus.PAID, OrderStatus.ACTIVE];

/** requested → paid | cancelled, paid → active | cancelled, active → cancelled. Everything else is refused. */
const ALLOWED_TRANSITIONS: Record<string, readonly string[]> = {
  [OrderStatus.REQUESTED]: [OrderStatus.PAID, OrderStatus.CANCELLED],
  [OrderStatus.PAID]: [OrderStatus.ACTIVE, OrderStatus.CANCELLED],
  [OrderStatus.ACTIVE]: [OrderStatus.CANCELLED],
  [OrderStatus.CANCELLED]: [],
};

export function canTransition(from: string, to: string): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export function toOrderDto(row: ITB_COUPLE_ORDER): CoupleOrderDto {
  return {
    id: row.uuid,
    product: row.product as ProductKey,
    amountCents: row.amount_cents,
    currency: DEFAULT_CURRENCY,
    status: row.status as OrderStatus,
    domain: row.domain,
    note: row.note,
    paymentReference: row.payment_reference,
    createdAt: Number(row.created_dt),
    paidAt: toNumberOrNull(row.paid_dt),
    activatedAt: toNumberOrNull(row.activated_dt),
    cancelledAt: toNumberOrNull(row.cancelled_dt),
    expiresAt: toNumberOrNull(row.expires_dt),
  };
}

/**
 * Telegram HTML for a new order. Telegram is a third party, so the notice names nobody: it carries
 * public ids and the PayNow reference, and the owner admin (`/couple/admin`) shows the rest.
 */
export function renderOrderNotice(order: ITB_COUPLE_ORDER, weddingUuid: string): string {
  return [
    "🧾 <b>New Twofold order</b>",
    `Product: <b>${escapeTelegramHtml(order.product)}</b> (S$${(order.amount_cents / 100).toFixed(2)})`,
    `Order: <code>${escapeTelegramHtml(order.uuid)}</code>`,
    `Wedding: <code>${escapeTelegramHtml(weddingUuid)}</code>`,
    `PayNow reference: <code>${escapeTelegramHtml(order.payment_reference)}</code>`,
  ].join("\n");
}

/** Telegram HTML for a "notify me" sign-up. The email stays in the database, never in the chat. */
export function renderInterestNotice(product: string, source: string | null): string {
  return [
    "🔔 <b>Twofold: notify me</b>",
    `Product: <b>${escapeTelegramHtml(product)}</b>`,
    source ? `From: ${escapeTelegramHtml(source)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Sends `html` to every subscribed owner chat. Fire-and-forget: never throws, no-op without a bot token. */
export type OwnerNotifier = (html: string) => Promise<void>;

export function createOwnerNotifier(db: KnexSqlUtilities): OwnerNotifier {
  const subscriptions = new TelegramLogSubscriptionService(db);
  return async (html) => {
    try {
      if (!getTelegramBotToken()) return;
      const chatIds = await subscriptions.listSubscribedChatIdsCached();
      await Promise.all(chatIds.map((chatId) => sendTelegramHtml(chatId, html)));
    } catch (err) {
      logger.warn(LOG_LABEL, `Owner notice not sent: ${toMessage(err)}`);
    }
  };
}

interface AdminOrderRow extends ITB_COUPLE_ORDER {
  wedding_slug: string;
  partner_one_name: string;
  partner_two_name: string;
  account_email: string | null;
}

/** Add-on orders (fulfilled by hand via PayNow), "notify me" interest and the owner's admin over both. */
export class CoupleOrderService {
  constructor(
    private db: KnexSqlUtilities,
    private weddings: CoupleWeddingService,
    private notify: OwnerNotifier,
    private now: () => number = Date.now,
    private newReference: () => string = () => `${PAYMENT_REFERENCE_PREFIX}${randomCode(PAYMENT_REFERENCE_LENGTH)}`,
  ) {}

  // ── Couple side ───────────────────────────────────────────────────────────

  async list(userId: number, weddingUuid: string): Promise<CoupleOrderDto[]> {
    const wedding = await this.weddings.loadOwned(userId, weddingUuid);
    const rows = await this.db.find<ITB_COUPLE_ORDER>(
      COUPLE_ORDER_TABLE,
      { wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
      { orderBy: "created_dt", orderDirection: "desc" },
    );
    return rows.map(toOrderDto);
  }

  async create(userId: number, weddingUuid: string, body: CoupleOrderBody): Promise<CoupleOrderDto> {
    const wedding = await this.weddings.loadOwned(userId, weddingUuid);
    const row = await this.insertOrder(wedding, userId, body, `user:${userId}`);
    void this.notify(renderOrderNotice(row, wedding.uuid));
    return toOrderDto(row);
  }

  /** Couples may cancel only an order that is still `requested`. */
  async cancel(userId: number, weddingUuid: string, orderUuid: string): Promise<CoupleOrderDto> {
    const wedding = await this.weddings.loadOwned(userId, weddingUuid);
    const order = await this.db.findOne<ITB_COUPLE_ORDER>(COUPLE_ORDER_TABLE, {
      uuid: orderUuid,
      wedding_id: wedding.id,
      record_status: RecordStatus.ACTIVE,
    });
    if (!order) throw new Exceptions.NotFound("Order not found");
    if (order.status !== OrderStatus.REQUESTED) throw new Exceptions.InvalidStatusTransition();
    const now = this.now();
    const [row] = await this.db.update<ITB_COUPLE_ORDER>(COUPLE_ORDER_TABLE, activeRow(order.id), {
      status: OrderStatus.CANCELLED,
      cancelled_dt: now,
      updated_by: `user:${userId}`,
      updated_dt: now,
    });
    return toOrderDto(row);
  }

  // ── "Notify me" interest (public) ─────────────────────────────────────────

  /** Same answer for a new row, a repeat tap and a honeypot hit: the endpoint never says who is on the list. */
  async registerInterest(body: CoupleInterestBody): Promise<CoupleInterestDto> {
    const registered: CoupleInterestDto = { registered: true };
    if (body.website) return registered;

    const existing = await this.db.findOne<ITB_COUPLE_INTEREST>(
      COUPLE_INTEREST_TABLE,
      { email: body.email, product: body.product, record_status: RecordStatus.ACTIVE },
      ["id"],
    );
    if (existing) return registered;

    const wedding = body.weddingId
      ? await this.db.findOne<ITB_COUPLE_WEDDING>(
          COUPLE_WEDDING_TABLE,
          { uuid: body.weddingId, record_status: RecordStatus.ACTIVE },
          ["id"],
        )
      : undefined;
    try {
      await this.db.insert<ITB_COUPLE_INTEREST>(COUPLE_INTEREST_TABLE, {
        email: body.email,
        product: body.product,
        source: body.source ?? null,
        wedding_id: wedding?.id ?? null,
        notified_dt: null,
        record_status: RecordStatus.ACTIVE,
        created_dt: this.now(),
        updated_dt: null,
      });
    } catch (err) {
      if (duplicateKeyName(err) === INTEREST_KEY) return registered; // lost a race with the same tap
      throw err;
    }
    void this.notify(renderInterestNotice(body.product, body.source ?? null));
    return registered;
  }

  // ── Owner admin ───────────────────────────────────────────────────────────

  async adminList(status: OrderStatus | undefined): Promise<CoupleAdminOrderDto[]> {
    const rows = await this.db.raw<AdminOrderRow[]>(
      `SELECT o.*, w.slug AS wedding_slug, w.partner_one_name, w.partner_two_name, u.email AS account_email
         FROM ${COUPLE_ORDER_TABLE} o
         JOIN ${COUPLE_WEDDING_TABLE} w ON w.id = o.wedding_id
         LEFT JOIN tb_aa_auth_user u ON u.id = o.user_id
        WHERE o.record_status = ? ${status ? "AND o.status = ?" : ""}
        ORDER BY o.created_dt DESC`,
      status ? [RecordStatus.ACTIVE, status] : [RecordStatus.ACTIVE],
    );
    return rows.map(toAdminOrderDto);
  }

  /** Manual grant or hand-made order for a site (by slug); starts `requested`, caps and duplicate rules apply. */
  async adminCreate(ownerId: number, body: CoupleAdminOrderCreateBody): Promise<CoupleAdminOrderDto> {
    const wedding = await this.db.findOne<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, {
      slug: body.weddingSlug,
      record_status: RecordStatus.ACTIVE,
    });
    if (!wedding) throw new Exceptions.NotFound("Wedding not found");
    const row = await this.insertOrder(wedding, wedding.user_id, body, `owner:${ownerId}`);
    return this.adminOne(row.id);
  }

  async adminSetStatus(ownerId: number, orderUuid: string, body: CoupleOrderStatusBody): Promise<CoupleAdminOrderDto> {
    const order = await this.db.findOne<ITB_COUPLE_ORDER>(COUPLE_ORDER_TABLE, {
      uuid: orderUuid,
      record_status: RecordStatus.ACTIVE,
    });
    if (!order) throw new Exceptions.NotFound("Order not found");
    if (!canTransition(order.status, body.status)) throw new Exceptions.InvalidStatusTransition();

    const now = this.now();
    const columns: Partial<ITB_COUPLE_ORDER> = { status: body.status, updated_by: `owner:${ownerId}`, updated_dt: now };
    const isDomain = order.product === ProductKey.CUSTOM_DOMAIN && order.domain !== null;
    let domainChange: string | null | undefined;

    if (body.status === OrderStatus.PAID) columns.paid_dt = now;
    if (body.status === OrderStatus.ACTIVE) {
      columns.activated_dt = now;
      const defaultExpiry = order.product === ProductKey.CUSTOM_DOMAIN ? now + CUSTOM_DOMAIN_TERM_MS : null;
      columns.expires_dt = body.expiresAt !== undefined ? body.expiresAt : defaultExpiry;
      if (isDomain) {
        await this.assertDomainFree(order.domain as string, order.wedding_id);
        domainChange = order.domain;
      }
    }
    if (body.status === OrderStatus.CANCELLED) {
      columns.cancelled_dt = now;
      if (isDomain) domainChange = null;
    }

    await this.db.update<ITB_COUPLE_ORDER>(COUPLE_ORDER_TABLE, activeRow(order.id), columns);
    if (domainChange !== undefined) await this.applyDomain(order, domainChange);
    return this.adminOne(order.id);
  }

  async adminInterest(product: ProductKey | undefined): Promise<CoupleAdminInterestDto[]> {
    const rows = await this.db.raw<(ITB_COUPLE_INTEREST & { wedding_slug: string | null })[]>(
      `SELECT i.*, w.slug AS wedding_slug
         FROM ${COUPLE_INTEREST_TABLE} i
         LEFT JOIN ${COUPLE_WEDDING_TABLE} w ON w.id = i.wedding_id
        WHERE i.record_status = ? ${product ? "AND i.product = ?" : ""}
        ORDER BY i.created_dt DESC`,
      product ? [RecordStatus.ACTIVE, product] : [RecordStatus.ACTIVE],
    );
    return rows.map((r) => ({
      email: r.email,
      product: r.product as ProductKey,
      source: r.source,
      weddingSlug: r.wedding_slug,
      createdAt: Number(r.created_dt),
      notifiedAt: toNumberOrNull(r.notified_dt),
    }));
  }

  /** Marks every not-yet-notified row of the product as announced (the 30-day PDPA clock starts here). */
  async adminMarkNotified(product: ProductKey): Promise<CoupleUpdatedDto> {
    const result = await this.db.raw(
      `UPDATE ${COUPLE_INTEREST_TABLE} SET notified_dt = ?, updated_dt = ?
        WHERE product = ? AND notified_dt IS NULL AND record_status = ?`,
      [this.now(), this.now(), product, RecordStatus.ACTIVE],
    );
    return { updated: affectedRows(result) };
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  /** Caps: 20 orders per wedding; one non-cancelled, unexpired order per product (so one open custom_domain). */
  private async insertOrder(
    wedding: ITB_COUPLE_WEDDING,
    userId: number,
    body: CoupleOrderBody,
    updatedBy: string,
  ): Promise<ITB_COUPLE_ORDER> {
    const now = this.now();
    const orders = await this.db.find<ITB_COUPLE_ORDER>(
      COUPLE_ORDER_TABLE,
      { wedding_id: wedding.id, record_status: RecordStatus.ACTIVE },
      { columns: ["product", "status", "expires_dt"] },
    );
    if (orders.length >= MAX_ORDERS_PER_WEDDING) throw new Exceptions.InvalidRequest("orders", "limit");
    const hasOpenOrder = orders.some(
      (o) =>
        o.product === body.product &&
        OPEN_STATUSES.includes(o.status) &&
        (o.expires_dt === null || Number(o.expires_dt) > now),
    );
    if (hasOpenOrder) throw new Exceptions.InvalidRequest("orders", "limit");
    if (body.product === ProductKey.CUSTOM_DOMAIN)
      await this.assertDomainFree(body.domain as string, wedding.id as number, true);

    for (let attempt = 1; ; attempt++) {
      try {
        return await this.db.insert<ITB_COUPLE_ORDER>(COUPLE_ORDER_TABLE, {
          uuid: crypto.randomUUID(),
          wedding_id: wedding.id as number,
          user_id: userId,
          product: body.product,
          amount_cents: ORDER_PRICE_CENTS[body.product],
          currency: DEFAULT_CURRENCY,
          status: OrderStatus.REQUESTED,
          domain: body.domain ?? null,
          note: body.note ?? null,
          payment_reference: this.newReference(),
          paid_dt: null,
          activated_dt: null,
          cancelled_dt: null,
          expires_dt: null,
          updated_by: updatedBy,
          record_status: RecordStatus.ACTIVE,
          created_dt: now,
          updated_dt: null,
        });
      } catch (err) {
        if (duplicateKeyName(err) !== REFERENCE_KEY || attempt >= CODE_GENERATION_ATTEMPTS) throw err;
      }
    }
  }

  /** A domain already held by another active wedding can't be ordered or activated. */
  private async assertDomainFree(domain: string, weddingId: number, onCreate = false): Promise<void> {
    const holder = await this.db.findOne<ITB_COUPLE_WEDDING>(
      COUPLE_WEDDING_TABLE,
      { custom_domain: domain, record_status: RecordStatus.ACTIVE },
      ["id"],
    );
    if (holder && holder.id !== weddingId) {
      // Ordering: a bad value for the domain field (400). Activating: a state conflict (409).
      if (onCreate) throw new Exceptions.InvalidRequest("domain", "format");
      throw new Exceptions.InvalidStatusTransition("This domain is already in use by another wedding.");
    }
  }

  /** Sets (or, for `null`, clears) the wedding's custom domain; clearing only when the order's domain is the one set. */
  private async applyDomain(order: ITB_COUPLE_ORDER, domain: string | null): Promise<void> {
    const wedding = await this.db.findOne<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, activeRow(order.wedding_id));
    if (!wedding) return;
    if (domain === null && wedding.custom_domain !== order.domain) return;
    await this.db.update<ITB_COUPLE_WEDDING>(COUPLE_WEDDING_TABLE, activeRow(wedding.id), {
      custom_domain: domain,
      updated_dt: this.now(),
    });
  }

  private async adminOne(orderId: number | undefined): Promise<CoupleAdminOrderDto> {
    const rows = await this.db.raw<AdminOrderRow[]>(
      `SELECT o.*, w.slug AS wedding_slug, w.partner_one_name, w.partner_two_name, u.email AS account_email
         FROM ${COUPLE_ORDER_TABLE} o
         JOIN ${COUPLE_WEDDING_TABLE} w ON w.id = o.wedding_id
         LEFT JOIN tb_aa_auth_user u ON u.id = o.user_id
        WHERE o.id = ?`,
      [orderId],
    );
    if (rows.length === 0) throw new Exceptions.NotFound("Order not found");
    return toAdminOrderDto(rows[0]);
  }
}

function toAdminOrderDto(row: AdminOrderRow): CoupleAdminOrderDto {
  return {
    ...toOrderDto(row),
    weddingSlug: row.wedding_slug,
    partnerNames: `${row.partner_one_name} & ${row.partner_two_name}`,
    accountEmail: row.account_email,
  };
}
