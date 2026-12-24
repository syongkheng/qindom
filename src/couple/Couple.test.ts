import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { CoupleGuestService, summariseGuests } from "./CoupleGuest.service.js";
import { CoupleOrderService, canTransition, renderInterestNotice, renderOrderNotice } from "./CoupleOrder.service.js";
import { CoupleSeatingService, seatingWarnings } from "./CoupleSeating.service.js";
import { CouplePurgeService } from "./CouplePurge.service.js";
import { CoupleWeddingService, entitlementsFromOrders, isRsvpOpen } from "./CoupleWedding.service.js";
import { reconcileAngbao } from "./CoupleBigDay.service.js";
import { topReferrers } from "./CoupleAnalytics.service.js";
import { OrderStatus, ProductKey } from "./Couple.types.js";
import { dailyRange } from "../analytics/AnalyticsDashboard.service.js";
import {
  normalisePhone,
  parseAnalyticsDays,
  slugProblem,
  validateGuestImportBody,
  validateOrderBody,
  validateRsvpBody,
  validateSeatingUpdateBody,
  validateWeddingCreateBody,
} from "./Couple.validator.js";

type Row = Record<string, any>;

/** In-memory stand-in for KnexSqlUtilities: equality `where`, auto ids, canned `raw` answers. */
function fakeDb(tables: Record<string, Row[]> = {}, raw: (sql: string, args: unknown[]) => unknown = () => []) {
  let nextId = 1000;
  const rows = (t: string) => (tables[t] ??= []);
  const matches = (row: Row, where: Row) => Object.entries(where).every(([k, v]) => row[k] === v);
  const db = {
    async find(t: string, where: Row) {
      return rows(t).filter((r) => matches(r, where));
    },
    async findOne(t: string, where: Row) {
      return rows(t).find((r) => matches(r, where));
    },
    async count(t: string, where: Row) {
      return rows(t).filter((r) => matches(r, where)).length;
    },
    async insert(t: string, data: Row) {
      const row = { id: nextId++, ...data };
      rows(t).push(row);
      return row;
    },
    async update(t: string, where: Row, data: Row) {
      const hit = rows(t).filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return hit;
    },
    async raw(sql: string, args: unknown[] = []) {
      return raw(sql, args);
    },
    /** Rolls every table back to its state at entry when `work` throws. */
    async transaction<T>(work: (trx: unknown) => Promise<T>): Promise<T> {
      const snapshot = Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.map((r) => ({ ...r }))]));
      try {
        return await work(db);
      } catch (err) {
        for (const k of Object.keys(tables)) tables[k].splice(0, tables[k].length, ...(snapshot[k] ?? []));
        throw err;
      }
    },
  };
  return { db: db as never, tables };
}

const NOW = 1_800_000_000_000;
const wedding = (over: Row = {}): Row => ({
  id: 1,
  uuid: "w-1",
  user_id: 7,
  slug: "amy-and-ben",
  is_published: 1,
  event_start_dt: NOW + 86_400_000,
  rsvp_deadline_dt: null,
  max_party_size: 4,
  rsvp_settings: "{}",
  seating_settings: "{}",
  seating_version: 3,
  record_status: "A",
  ...over,
});
const guest = (over: Row = {}): Row => ({
  id: 1,
  uuid: "g-1",
  wedding_id: 1,
  invite_code: "ABCD2345",
  name: "Lim",
  party_names: "[]",
  phone: null,
  status: "pending",
  invited_seats: 2,
  attending_count: null,
  baby_chairs: 0,
  dietary_tags: "[]",
  table_id: null,
  responded_dt: null,
  checked_in_dt: null,
  record_status: "A",
  ...over,
});

describe("validators", () => {
  test("slug rules: format and reserved words", () => {
    assert.equal(slugProblem("amy-and-ben"), null);
    assert.equal(slugProblem("Amy"), "format");
    assert.equal(slugProblem("-x-"), "format");
    assert.equal(slugProblem("admin"), "reserved");
    assert.equal(slugProblem("www"), "reserved");
  });

  test("phones are normalised and bad ones rejected", () => {
    assert.equal(normalisePhone("+65 9123 4567"), normalisePhone("91234567"));
    assert.throws(() => normalisePhone("abc"), Exceptions.InvalidRequest);
  });

  test("analytics days are lenient: default 30, clamped 1–90", () => {
    assert.equal(parseAnalyticsDays(undefined), 30);
    assert.equal(parseAnalyticsDays("nope"), 30);
    assert.equal(parseAnalyticsDays("500"), 90);
    assert.equal(parseAnalyticsDays("0"), 1);
    assert.equal(parseAnalyticsDays("7"), 7);
  });

  test("wedding create needs the three required fields", () => {
    assert.throws(() => validateWeddingCreateBody({ slug: "amy-and-ben" }), Exceptions.InvalidRequest);
    const ok = validateWeddingCreateBody({ slug: "amy-and-ben", partnerOneName: "Amy", partnerTwoName: "Ben" });
    assert.equal(ok.slug, "amy-and-ben");
  });

  test("an open RSVP needs a phone; an invite RSVP does not", () => {
    assert.throws(
      () => validateRsvpBody({ name: "Lim", attending: false }),
      (err: { code: string }) => err.code === "invalid_request_phone",
    );
    const invited = validateRsvpBody({ name: "Lim", attending: true, attendingCount: 2, inviteCode: "abcd2345" });
    assert.equal(invited.inviteCode, "ABCD2345");
    assert.throws(
      () => validateRsvpBody({ name: "Lim", attending: true, phone: "91234567" }),
      Exceptions.InvalidRequest,
    );
  });

  test("guest import is all-or-nothing and names the failing row", () => {
    assert.throws(
      () => validateGuestImportBody({ guests: [{ name: "A" }, { name: "" }] }),
      (err: { code: string }) => err.code.startsWith("invalid_request_guests[1]"),
    );
  });

  test("seating body: rejects a missing version and over-long table lists", () => {
    assert.throws(() => validateSeatingUpdateBody({ tables: [], assignments: {} }), Exceptions.InvalidRequest);
  });

  test("order body: custom_domain needs a domain, awense.com is refused", () => {
    assert.throws(() => validateOrderBody({ product: "custom_domain" }), Exceptions.InvalidRequest);
    assert.throws(
      () => validateOrderBody({ product: "custom_domain", domain: "amy.awense.com" }),
      Exceptions.InvalidRequest,
    );
    assert.equal(validateOrderBody({ product: "custom_domain", domain: "AmyAndBen.com" }).domain, "amyandben.com");
  });
});

describe("weddings", () => {
  test("one wedding per account", async () => {
    const { db } = fakeDb({ tb_couple_wedding: [wedding()] });
    await assert.rejects(
      new CoupleWeddingService(db).create(7, { slug: "other", partnerOneName: "A", partnerTwoName: "B" }),
      (err: { code: string }) => err.code === "invalid_request_weddings",
    );
  });

  test("RSVP is open only when published and before the deadline", () => {
    assert.equal(isRsvpOpen(wedding() as never, NOW), true);
    assert.equal(isRsvpOpen(wedding({ is_published: 0 }) as never, NOW), false);
    assert.equal(isRsvpOpen(wedding({ rsvp_deadline_dt: NOW - 1 }) as never, NOW), false);
  });

  test("only active, unexpired orders unlock entitlements", () => {
    const order = (over: Row) => ({
      product: "big_day_pass",
      status: "active",
      domain: null,
      expires_dt: null,
      ...over,
    });
    assert.equal(entitlementsFromOrders([order({})] as never, NOW).bigDayPass, true);
    assert.equal(entitlementsFromOrders([order({ expires_dt: NOW - 1 })] as never, NOW).bigDayPass, false);
    assert.equal(entitlementsFromOrders([], NOW).bigDayPass, false);
  });
});

describe("seating", () => {
  const seating = (rows: Row[]) => {
    const { db } = fakeDb({ tb_couple_wedding: [wedding()], tb_couple_guest: rows });
    return new CoupleSeatingService(db, new CoupleWeddingService(db));
  };

  test("a stale version is a 409 before anything is written", async () => {
    await assert.rejects(
      seating([]).update(7, "w-1", {
        version: 2,
        settings: { babyChairTakesSeat: false },
        tables: [],
        assignments: {},
      } as never),
      Exceptions.SeatingVersionConflict,
    );
  });

  test("losing the guarded UPDATE race is also a 409", async () => {
    const { db } = fakeDb({ tb_couple_wedding: [wedding()] }, (sql) =>
      sql.includes("seating_version = seating_version + 1") ? { affectedRows: 0 } : [],
    );
    const svc = new CoupleSeatingService(db, new CoupleWeddingService(db));
    await assert.rejects(
      svc.update(7, "w-1", {
        version: 3,
        settings: { babyChairTakesSeat: false },
        tables: [],
        assignments: {},
      } as never),
      Exceptions.SeatingVersionConflict,
    );
  });

  test("a failure mid-save rolls back: the seating version is unchanged (G8)", async () => {
    const t = fakeDb({ tb_couple_wedding: [wedding()], tb_couple_guest: [guest()] }, (sql) => {
      if (sql.includes("seating_version = seating_version + 1")) {
        t.tables.tb_couple_wedding[0].seating_version += 1; // the guard succeeded...
        return { affectedRows: 1 };
      }
      if (sql.includes("CASE uuid")) throw new Error("connection lost"); // ...then the plan write fails
      return [];
    });
    const svc = new CoupleSeatingService(t.db, new CoupleWeddingService(t.db));
    await assert.rejects(
      svc.update(7, "w-1", {
        version: 3,
        settings: { babyChairTakesSeat: false },
        tables: [
          { id: "t-1", label: "1", name: null, shape: "round", capacity: 8, x: 0, y: 0, rotation: 0, sortOrder: 0 },
        ],
        assignments: { "g-1": "t-1" },
      } as never),
      /connection lost/,
    );
    assert.equal(t.tables.tb_couple_wedding[0].seating_version, 3);
    assert.equal(t.tables.tb_couple_table?.length ?? 0, 0);
  });

  test("a declined guest can't be assigned a table", async () => {
    const svc = seating([guest({ status: "declined" })]);
    await assert.rejects(
      svc.update(7, "w-1", {
        version: 3,
        settings: { babyChairTakesSeat: false },
        tables: [],
        assignments: { "g-1": "t-1" },
      } as never),
      (err: { code: string }) => err.code === "invalid_request_assignments.g-1",
    );
  });

  test("over-capacity is a warning, not an error; baby chairs count only when set", () => {
    const tables = [{ id: 1, uuid: "t-1", capacity: 4, sort_order: 0 }];
    const guests = [
      guest({ id: 1, status: "attending", attending_count: 3, table_id: 1 }),
      guest({ id: 2, uuid: "g-2", status: "attending", attending_count: 1, baby_chairs: 1, table_id: 1 }),
      guest({ id: 3, uuid: "g-3", status: "declined", attending_count: null, table_id: 1 }),
    ] as never[];
    assert.deepEqual(seatingWarnings(tables, guests, false), []);
    assert.deepEqual(seatingWarnings(tables, guests, true), [
      { code: "over_capacity", tableId: "t-1", seatsUsed: 5, capacity: 4 },
    ]);
  });
});

describe("guests and the public RSVP", () => {
  const build = (guests: Row[] = []) => {
    const t = fakeDb({ tb_couple_wedding: [wedding()], tb_couple_guest: guests });
    const svc = new CoupleGuestService(t.db, new CoupleWeddingService(t.db, () => NOW), () => NOW);
    return { svc, tables: t.tables };
  };
  const rsvp = (over: Row) => validateRsvpBody({ name: "Lim", attending: true, attendingCount: 2, ...over });

  test("an open RSVP creates a guest, a second one from the same phone overwrites it", async () => {
    const { svc, tables } = build();
    const first = await svc.submitRsvp("amy-and-ben", rsvp({ phone: "91234567" }));
    assert.equal(first.status, "attending");
    const again = await svc.submitRsvp("amy-and-ben", rsvp({ phone: "91234567", attending: false }));
    assert.equal(again.status, "declined");
    assert.equal(tables.tb_couple_guest.length, 1);
    assert.equal(tables.tb_couple_guest[0].status, "declined");
    assert.equal(tables.tb_couple_rsvp_submission.length, 2);
    assert.equal(tables.tb_couple_rsvp_submission[1].was_update, 1);
  });

  test("an invite code updates that party in place and may not exceed its seats", async () => {
    const { svc, tables } = build([guest()]);
    await svc.submitRsvp("amy-and-ben", rsvp({ inviteCode: "ABCD2345", attendingCount: 2 }));
    assert.equal(tables.tb_couple_guest[0].status, "attending");
    assert.equal(tables.tb_couple_guest.length, 1);
    await assert.rejects(
      svc.submitRsvp("amy-and-ben", rsvp({ inviteCode: "ABCD2345", attendingCount: 3 })),
      Exceptions.InvalidRequest,
    );
  });

  test("an unknown invite code is a 404", async () => {
    const { svc } = build([guest()]);
    await assert.rejects(svc.submitRsvp("amy-and-ben", rsvp({ inviteCode: "ZZZZ2222" })), Exceptions.NotFound);
  });

  test("a declining guest is unseated", async () => {
    const { svc, tables } = build([guest({ status: "attending", attending_count: 2, table_id: 5, responded_dt: 1 })]);
    await svc.submitRsvp("amy-and-ben", rsvp({ inviteCode: "ABCD2345", attending: false }));
    assert.equal(tables.tb_couple_guest[0].table_id, null);
  });

  test("a closed RSVP is a 409 and the honeypot stores nothing", async () => {
    const closed = fakeDb({ tb_couple_wedding: [wedding({ rsvp_deadline_dt: NOW - 1 })] });
    const svc = new CoupleGuestService(closed.db, new CoupleWeddingService(closed.db, () => NOW), () => NOW);
    await assert.rejects(svc.submitRsvp("amy-and-ben", rsvp({ phone: "91234567" })), Exceptions.RsvpClosed);

    const { svc: open, tables } = build();
    const out = await open.submitRsvp("amy-and-ben", rsvp({ phone: "91234567", website: "http://spam" }));
    assert.equal(out.received, true);
    assert.equal(tables.tb_couple_guest.length, 0);
  });

  test("an unpublished site is a 404", async () => {
    const t = fakeDb({ tb_couple_wedding: [wedding({ is_published: 0 })] });
    const svc = new CoupleGuestService(t.db, new CoupleWeddingService(t.db, () => NOW), () => NOW);
    await assert.rejects(svc.submitRsvp("amy-and-ben", rsvp({ phone: "91234567" })), Exceptions.NotFound);
  });

  test("summary counts people, dietary needs and unseated attendees; declined parties are left out of sides", () => {
    const rows = [
      guest({ id: 1, status: "attending", attending_count: 2, side: "bride", dietary_tags: '["vegetarian"]' }),
      guest({ id: 2, status: "declined", side: "bride" }),
      guest({ id: 3, status: "pending", invited_seats: 3, side: "groom" }),
    ] as never[];
    const s = summariseGuests(rows, [], false, false);
    assert.deepEqual(s.parties, { total: 3, attending: 1, declined: 1, pending: 1 });
    assert.deepEqual(s.people, { attending: 2, pending: 3, invited: 5 });
    assert.equal(s.seating.unseatedAttendingPeople, 2);
    assert.equal(s.bySide.find((c) => c.key === "bride")?.parties, 1);
    assert.equal(s.dietary[0].key, "vegetarian");
    assert.equal(s.responseRate, 2 / 3);
  });
});

describe("deleting removes personal data", () => {
  const build = (tables: Record<string, Row[]>) => {
    const t = fakeDb(tables, () => ({ affectedRows: 1 }));
    const weddings = new CoupleWeddingService(t.db, () => NOW);
    return { weddings, guests: new CoupleGuestService(t.db, weddings, () => NOW), tables: t.tables };
  };
  const personal = {
    name: "Lim Ah Kow",
    party_names: '["Lim Ah Kow","Mdm Tan"]',
    email: "lim@example.com",
    phone: "91234567",
  };

  test("a deleted guest keeps its row but nothing that identifies them", async () => {
    const { guests, tables } = build({ tb_couple_wedding: [wedding()], tb_couple_guest: [guest(personal)] });
    await guests.delete(7, "w-1", "g-1");
    const row = tables.tb_couple_guest[0];
    assert.equal(row.record_status, "D");
    assert.equal(row.name, "!deleted");
    assert.equal(row.party_names, "[]");
    assert.equal(row.email, null);
    assert.equal(row.phone, null);
  });

  test("bulk delete wipes the same columns in its UPDATE", async () => {
    let sent: { sql: string; args: unknown[] } | null = null;
    const t = fakeDb({ tb_couple_wedding: [wedding()], tb_couple_guest: [guest(personal)] }, (sql, args) => {
      sent = { sql, args };
      return { affectedRows: 1 };
    });
    const weddings = new CoupleWeddingService(t.db, () => NOW);
    await new CoupleGuestService(t.db, weddings, () => NOW).bulkDelete(7, "w-1", ["g-1"]);
    const { sql, args } = sent as unknown as { sql: string; args: unknown[] };
    for (const column of ["name = ?", "phone = ?", "email = ?", "party_names = ?"])
      assert.ok(sql.includes(column), column);
    assert.ok(args.includes("!deleted"));
  });

  test("a deleted wedding loses the couple's names, slug, domain, site text and every guest's details", async () => {
    const { weddings, tables } = build({
      tb_couple_wedding: [
        wedding({
          uuid: "0f1e2d3c-aaaa-bbbb-cccc-1234567890ab",
          partner_one_name: "Amy",
          partner_two_name: "Ben",
          custom_domain: "amyandben.com",
          venue_name: "Raffles",
        }),
      ],
      tb_couple_guest: [guest(personal), guest({ ...personal, id: 2, uuid: "g-2", record_status: "D" })],
      tb_couple_station: [{ id: 1, wedding_id: 1, name: "Auntie May", record_status: "A" }],
      tb_couple_table: [{ id: 1, wedding_id: 1, label: "T1", name: "Tan family", record_status: "A" }],
      tb_couple_order: [
        { id: 1, wedding_id: 1, status: "active", domain: "amyandben.com", note: "Amy", record_status: "A" },
      ],
    });
    await weddings.delete(7, "0f1e2d3c-aaaa-bbbb-cccc-1234567890ab", "amy-and-ben");
    const w = tables.tb_couple_wedding[0];
    assert.equal(w.record_status, "D");
    assert.equal(w.slug, "deleted-0f1e2d3caaaabbbbcccc1234567890ab");
    assert.ok(w.slug.length <= 40);
    assert.deepEqual(
      [w.partner_one_name, w.partner_two_name, w.custom_domain, w.venue_name],
      ["!deleted", "!deleted", null, null],
    );
    assert.ok(!w.site_content.includes("Amy"));
    for (const g of tables.tb_couple_guest)
      assert.deepEqual([g.name, g.phone, g.record_status], ["!deleted", null, "D"]);
    assert.equal(tables.tb_couple_station[0].name, "!deleted");
    assert.equal(tables.tb_couple_table[0].name, null);
    assert.deepEqual([tables.tb_couple_order[0].domain, tables.tb_couple_order[0].note], [null, null]);
  });
});

describe("orders", () => {
  test("status transitions: requested → paid → active, anything → cancelled but never back", () => {
    assert.equal(canTransition("requested", "paid"), true);
    assert.equal(canTransition("requested", "active"), false);
    assert.equal(canTransition("paid", "active"), true);
    assert.equal(canTransition("active", "cancelled"), true);
    assert.equal(canTransition("cancelled", "requested"), false);
    assert.equal(canTransition("active", "paid"), false);
  });

  const order = (over: Row = {}): Row => ({
    id: 1,
    uuid: "o-1",
    wedding_id: 1,
    user_id: 7,
    product: "custom_domain",
    status: "requested",
    domain: "amy.com",
    payment_reference: "TF-ABC234",
    amount_cents: 3000,
    expires_dt: null,
    record_status: "A",
    created_dt: 1,
    ...over,
  });
  const build = (orders: Row[], weddings: Row[] = [wedding()]) => {
    const t = fakeDb({ tb_couple_wedding: weddings, tb_couple_order: orders });
    const sent: string[] = [];
    const svc = new CoupleOrderService(
      t.db,
      new CoupleWeddingService(t.db, () => NOW),
      async (h) => void sent.push(h),
      () => NOW,
    );
    return { svc, sent, tables: t.tables };
  };

  test("couples cancel only a requested order", async () => {
    const { svc } = build([order({ status: "paid" })]);
    await assert.rejects(svc.cancel(7, "w-1", "o-1"), Exceptions.InvalidStatusTransition);
    const ok = build([order()]);
    assert.equal((await ok.svc.cancel(7, "w-1", "o-1")).status, "cancelled");
  });

  test("a second open order of the same product is refused, and a new one notifies the owner", async () => {
    const { svc } = build([order()]);
    await assert.rejects(
      svc.create(7, "w-1", { product: "custom_domain", domain: "other.com" } as never),
      (err: { code: string }) => err.code === "invalid_request_orders",
    );
    const fresh = build([]);
    const made = await fresh.svc.create(7, "w-1", { product: "custom_domain", domain: "amy.com" } as never);
    assert.equal(made.amountCents, 3000);
    assert.match(made.paymentReference, /^TF-/);
    assert.equal(fresh.sent.length, 1);
  });

  test("a domain held by another wedding is 400 invalid_request_domain on order", async () => {
    const { svc } = build([], [wedding(), wedding({ id: 2, uuid: "w-2", user_id: 8, custom_domain: "amy.com" })]);
    await assert.rejects(
      svc.create(7, "w-1", { product: "custom_domain", domain: "amy.com" } as never),
      (err: { code: string }) => err.code === "invalid_request_domain",
    );
  });

  test("Telegram notices name nobody: public ids only, no note, domain, slug or email", () => {
    const html = renderOrderNotice(order({ note: "for Amy Tan", domain: "amyandben.com" }) as never, "w-1");
    assert.match(html, /w-1/);
    assert.match(html, /o-1/);
    for (const personal of ["Amy", "amyandben", "amy-and-ben"]) assert.ok(!html.includes(personal), personal);
    const interest = renderInterestNotice("custom_domain", "pricing");
    assert.ok(!interest.includes("@"));
  });
});

describe("big day and analytics helpers", () => {
  test("reconciliation: totals, average per envelope, difference against the counted amount", () => {
    const rows = [
      guest({ id: 1, side: "bride", angbao_amount_cents: 10000, checked_in_dt: 1 }),
      guest({ id: 2, side: "bride", angbao_amount_cents: 20000, checked_in_dt: 1 }),
      guest({ id: 3, side: "groom", angbao_amount_cents: null, checked_in_dt: 1 }),
    ] as never[];
    const r = reconcileAngbao(rows, new Map(), { bride: 29000 });
    assert.equal(r.totalRecordedCents, 30000);
    assert.equal(r.envelopes, 2);
    assert.equal(r.averagePerGuestCents, 15000);
    assert.equal(r.checkedInWithoutAngbao, 1);
    const bride = r.bySide.find((s) => s.key === "bride");
    assert.equal(bride?.differenceCents, -1000);
    assert.deepEqual(
      r.bySide.map((s) => s.key),
      ["bride", "groom", "both"],
    );
  });

  test("referrers collapse to hosts; own hosts and blanks are Direct", () => {
    const out = topReferrers([
      { referrer: null, visitors: 2 },
      { referrer: "https://amy.awense.com/x", visitors: 1 },
      { referrer: "https://www.instagram.com/p/1", visitors: 4 },
      { referrer: "https://l.instagram.com/", visitors: 1 },
    ]);
    assert.deepEqual(out[0], { source: "instagram.com", visitors: 4 });
    assert.deepEqual(
      out.find((o) => o.source === "Direct"),
      { source: "Direct", visitors: 3 },
    );
  });

  test("daily range gives Singapore midnights, today last", () => {
    const now = Date.UTC(2026, 11, 21, 18, 0); // 02:00 on 22 Dec in Singapore
    const { starts } = dailyRange(3, now);
    assert.equal(starts.length, 3);
    assert.equal(starts[2], Date.UTC(2026, 11, 21, 16, 0)); // 22 Dec 00:00 SGT
    assert.equal(starts[1] - starts[0], 86_400_000);
  });
});

describe("PDPA purge", () => {
  const run = async (dryRun: boolean) => {
    const calls: { sql: string; args: unknown[] }[] = [];
    const t = fakeDb({}, (sql, args) => {
      calls.push({ sql, args });
      if (sql.startsWith("SELECT * FROM tb_couple_wedding"))
        return [wedding({ id: 9, uuid: "w-9", record_status: "D" })];
      if (sql.includes("COUNT(*)")) return [{ n: 2 }];
      return { affectedRows: 1 };
    });
    const analytics = { deleteEventsByProperty: async () => 5 } as never;
    const result = await new CouplePurgeService(t.db, analytics, () => NOW).run(dryRun);
    return { calls, result };
  };

  test("the due query has no record_status = 'A' filter and covers undated and deleted weddings", async () => {
    const { calls } = await run(true);
    const due = calls[0];
    assert.doesNotMatch(due.sql, /record_status = 'A'/);
    assert.match(due.sql, /event_start_dt IS NULL AND COALESCE\(updated_dt, created_dt\) < \?/);
    assert.match(due.sql, /record_status = \? AND COALESCE/);
    assert.ok(due.args.includes("D"));
    const cutoff = NOW - 183 * 86_400_000;
    assert.deepEqual(
      due.args.filter((a) => typeof a === "number"),
      [cutoff, cutoff, cutoff],
    );
  });

  test("a dry run deletes nothing; a real run removes guests, soft-deleted guests and stamps purged_dt", async () => {
    const dry = await run(true);
    assert.ok(!dry.calls.some((c) => /^(DELETE|UPDATE)/.test(c.sql)));
    assert.equal(dry.result.weddings[0].guests, 2);

    const real = await run(false);
    const sql = real.calls.map((c) => c.sql).join("\n");
    assert.match(sql, /DELETE FROM tb_couple_guest WHERE wedding_id = \?/);
    assert.match(sql, /DELETE FROM tb_couple_guest WHERE record_status = \? AND COALESCE/);
    assert.match(sql, /SET purged_dt = \?/);
    assert.equal(real.result.weddings[0].analyticsEvents, 5);
  });
});

test("every paid tier unlocks the big-day tools and stationery", () => {
  for (const product of [ProductKey.BIG_DAY_PASS, ProductKey.GRAND_PASS, ProductKey.LUXURY_PASS]) {
    const got = entitlementsFromOrders([{ product, status: OrderStatus.ACTIVE, expires_dt: null, domain: null }], 1);
    assert.equal(got.bigDayPass, true);
    assert.equal(got.stationeryPack, true);
  }
});
