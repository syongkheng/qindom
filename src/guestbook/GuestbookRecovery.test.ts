import { after, before, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import type { MailOptions } from "../utils/MailerUtilities.js";
import { logger } from "../utils/logging/Logger.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { Time } from "../constants/Time.js";
import { deletedPlaceholder } from "../auth/AccountDeletion.placeholder.js";
import { EXTRA_TABLE_NO } from "./Guestbook.constants.js";
import { GuestbookAdminService } from "./GuestbookAdmin.service.js";
import { GuestbookRelay } from "./Guestbook.relay.js";
import { NOTE_KEY_ENV, recoveryUnlock, sealNote, signUnlock } from "./Guestbook.notes.js";
import { MAX_PROOF_BYTES, openProof, proofMime, proofSha256, sealProof } from "./GuestbookRecovery.proof.js";
import { GuestbookRecoveryService, RecoveryInput } from "./GuestbookRecovery.service.js";

// test values only: nothing here loads an env file
process.env[NOTE_KEY_ENV] = "cd".repeat(32);
process.env.JWT_SECRET = "recovery-test-secret";

const USERS = "tb_aa_auth_user";
const EVENTS = "tb_guestbook_event";
const GUESTS = "tb_guestbook_guest";
const MESSAGES = "tb_guestbook_message";
const AUDIT = "tb_guestbook_note_recovery";

const ADMIN_EMAIL = "admin@example.com";
const COUPLE_EMAIL = "couple@example.com";
const ADMIN_ID = "Adm1nAbc";
const CODE = "482913";
const REASON = "The couple lost access to their email account";
const NOTE = "only for the couple 秘密";
const PROOF = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("signed consent of Mei and Jun")]);

type Row = Record<string, any>;

/** In-memory stand-in for KnexSqlUtilities; honours `columns`, and notes every write. */
function fakeDb() {
  const tables = new Map<string, Row[]>();
  const rows = (table: string) => tables.get(table) ?? tables.set(table, []).get(table)!;
  const matching = (table: string, where: Row) =>
    rows(table).filter((row) => Object.entries(where).every(([k, v]) => row[k] === v));
  const pick = (row: Row, columns?: readonly string[]) =>
    !columns || columns[0] === "*" ? { ...row } : Object.fromEntries(columns.map((c) => [c, row[c]]));
  const writes: string[] = [];
  const failing: { when?: (table: string, row: Row) => boolean } = {};
  const db = {
    async insert(table: string, data: Row) {
      if (failing.when?.(table, data)) throw new Error("Insert failed");
      const row = { id: rows(table).length + 1, ...data };
      rows(table).push(row);
      writes.push(`insert ${table}`);
      return { ...row };
    },
    async findOne(table: string, where: Row, columns?: readonly string[]) {
      const row = matching(table, where)[0];
      return row ? pick(row, columns) : undefined;
    },
    async find(table: string, where: Row, options: { columns?: readonly string[] } = {}) {
      return matching(table, where).map((row) => pick(row, options.columns));
    },
    async update(table: string) {
      writes.push(`update ${table}`);
      return [];
    },
  };
  return { db: db as unknown as KnexSqlUtilities, rows, writes, failing };
}

const scratch: string[] = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-"));
  scratch.push(dir);
  return dir;
};

before(() => {
  mock.method(logger, "warn", () => {});
  mock.method(logger, "error", () => {});
});

after(() => {
  mock.restoreAll();
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

/** An owner, a guestbook for a couple with two secret notes, and files to hand the tool. */
async function setup() {
  const fake = fakeDb();
  const { db } = fake;
  const active = { record_status: RecordStatus.ACTIVE };
  await db.insert<Row>(USERS, {
    external_id: ADMIN_ID,
    email: ADMIN_EMAIL,
    email_verified: 1,
    roles: '["SYSTEM_R5"]',
    ...active,
  });
  await db.insert<Row>(USERS, {
    external_id: "Couple01",
    email: COUPLE_EMAIL,
    email_verified: 1,
    roles: "[]",
    ...active,
  });
  await db.insert<Row>(EVENTS, { user_id: 2, title: "Mei & Jun", couple_email: COUPLE_EMAIL, ...active });
  const guest = (nickname: string, table_no = 0, status: string = RecordStatus.ACTIVE) =>
    db.insert<Row>(GUESTS, { event_id: 1, nickname, table_no, avatar: "{}", record_status: status, created_dt: 1 });
  await guest("May"); // 1
  await guest("", EXTRA_TABLE_NO); // 2
  await guest("Gone", 0, RecordStatus.DELETED); // 3
  const message = (guestId: number, note: string | null, more: Row = {}) =>
    db.insert<Row>(MESSAGES, {
      event_id: 1,
      guest_id: guestId,
      public_text: "=hello",
      private_text: note === null ? null : sealNote(note, 1, guestId),
      is_hidden: 0,
      created_dt: Date.UTC(2027, 0, 1),
      ...active,
      ...more,
    });
  await message(1, NOTE); // 1
  await message(1, null); // 2
  await message(1, "=2+2", { is_hidden: 1, public_text: null }); // 3
  await message(1, "a deleted note", { record_status: RecordStatus.DELETED }); // 4
  await message(3, "a removed guest's note"); // 5
  fake.writes.length = 0;

  const projectDir = tempDir();
  fs.mkdirSync(path.join(projectDir, "logs"));
  const work = tempDir();
  const proofPath = path.join(work, "consent.jpg");
  fs.writeFileSync(proofPath, PROOF);
  const out = path.join(work, "notes.csv");

  const sent: MailOptions[] = [];
  const said: string[] = [];
  /** What the admin types, in turn; null gives up. A function is run first, to change things meanwhile. */
  const typed: (string | null | (() => string))[] = [CODE];
  const state = { time: 1_000_000, mailFails: (_: MailOptions) => false, requests: 0 };
  const service = new GuestbookRecoveryService(db, {
    sendMail: async (mail) => {
      if (state.mailFails(mail)) throw Object.assign(new Error(`refused ${mail.to}`), { code: "EAUTH" });
      sent.push(mail);
    },
    prompt: async () => {
      assert.ok(typed.length > 0, "asked for one code too many");
      const next = typed.shift()!;
      return typeof next === "function" ? next() : next;
    },
    say: (line) => void said.push(line),
    projectDir,
    osUser: "ubuntu",
    now: () => state.time,
    requestId: () => `00000000-0000-4000-8000-00000000000${++state.requests}`,
    generateCode: () => CODE,
  });
  const input: RecoveryInput = { eventId: "1", adminId: ADMIN_ID, reason: REASON, proofPath, outPath: out };
  const audit = () => fake.rows(AUDIT);
  const trail = () => audit().map((row) => `${row.step}:${row.outcome}${row.detail ? `:${row.detail}` : ""}`);
  return { ...fake, service, input, out, work, projectDir, proofPath, sent, said, typed, state, audit, trail };
}

const HAPPY_TRAIL = [
  "request:started:recover notes",
  "proof:ok",
  "code_sent:ok",
  "code_check:ok",
  "decrypt:started",
  "decrypt:ok",
  "notice:ok",
  "file:ok",
];

describe("Secret note recovery", () => {
  test("writes the couple's export, records each step and tells the couple", async () => {
    const t = await setup();
    const result = await t.service.recover(t.input);
    assert.equal(result.ok, true, result.message);
    assert.equal(result.warning, undefined);
    assert.match(result.message, /Recovered 2 secret note\(s\)/);
    assert.deepEqual(t.trail(), HAPPY_TRAIL);

    // exactly the file the couple's own export gives, readable by the admin alone
    const admin = new GuestbookAdminService(t.db, new GuestbookRelay());
    const session = { externalId: "Couple01", sessionToken: "s" };
    const theirs = await admin.exportCsv(2, 1, {
      ...session,
      unlockToken: signUnlock({ ...session, userId: 2, eventId: 1, coupleEmail: COUPLE_EMAIL }),
    });
    const file = fs.readFileSync(t.out, "utf8");
    assert.equal(file, theirs);
    assert.ok(file.includes(NOTE) && file.includes('"\'=2+2"') && file.includes('"\'=hello"'));
    assert.ok(!file.includes("a deleted note") && !file.includes("a removed guest"));
    assert.equal(fs.statSync(t.out).mode & 0o777, 0o600);

    const rows = t.audit();
    for (const row of rows) {
      assert.equal(row.request_id, "00000000-0000-4000-8000-000000000001");
      assert.deepEqual(
        [row.admin_external_id, row.event_id, row.reason, row.os_user, row.created_dt],
        [ADMIN_ID, 1, REASON, "ubuntu", 1_000_000],
      );
    }
    const decrypt = rows.filter((row) => row.step === "decrypt");
    for (const row of decrypt) {
      assert.deepEqual([row.note_count, JSON.parse(row.message_ids)], [2, [1, 3]]);
      assert.equal(row.couple_email_hash, sha256Hex(COUPLE_EMAIL));
      assert.deepEqual([row.admin_user_id, row.admin_email], [1, ADMIN_EMAIL]);
      assert.deepEqual(
        [row.proof_sha256, row.proof_mime, row.proof_size],
        [proofSha256(PROOF), "image/jpeg", PROOF.length],
      );
      assert.equal(row.proof_blob, undefined);
    }
    // the proof is kept once, sealed
    const proofRow = rows.find((row) => row.step === "proof")!;
    assert.ok(!proofRow.proof_blob.includes(Buffer.from("signed consent")));
    assert.deepEqual(openProof(proofRow.proof_blob, { requestId: proofRow.request_id, eventId: 1 }), PROOF);
    assert.throws(() => openProof(proofRow.proof_blob, { requestId: proofRow.request_id, eventId: 2 }));

    // only ever added to: nothing else in the database is written either
    assert.deepEqual([...new Set(t.writes)], [`insert ${AUDIT}`]);

    const [codeMail, notice] = t.sent;
    assert.equal(t.sent.length, 2);
    assert.equal(codeMail.to, ADMIN_EMAIL);
    assert.ok(codeMail.html!.includes(CODE) && codeMail.html!.includes("Mei &amp; Jun"));
    assert.equal(notice.to, COUPLE_EMAIL);
    assert.ok(notice.html!.includes("https://wedding.awense.com/privacy") && notice.html!.includes(result.requestId));
    assert.ok(!t.sent.some((mail) => JSON.stringify(mail).includes(NOTE)));

    const kept = JSON.stringify(rows.map(({ proof_blob, ...row }) => row));
    const printed = [...t.said, result.message].join("\n");
    for (const secret of [NOTE, CODE]) assert.ok(!kept.includes(secret) && !printed.includes(secret));
    assert.ok(!printed.includes(ADMIN_EMAIL) && !printed.includes(COUPLE_EMAIL));
  });

  test("nothing is opened unless the row saying so is written first", async () => {
    for (const step of ["request", "proof", "code_sent", "code_check", "decrypt"]) {
      const t = await setup();
      t.failing.when = (table, row) => table === AUDIT && row.step === step;
      await assert.rejects(t.service.recover(t.input), /Insert failed/, step);
      assert.ok(!fs.existsSync(t.out), step);
      assert.ok(!t.audit().some((row) => row.step === "decrypt" || row.step === "file"), step);
    }
    // the result must be recorded too, and the file, or nothing is handed out
    for (const [step, outcome] of [
      ["decrypt", "ok"],
      ["file", "ok"],
    ]) {
      const t = await setup();
      t.failing.when = (table, row) => table === AUDIT && row.step === step && row.outcome === outcome;
      await assert.rejects(t.service.recover(t.input), /Insert failed/);
      assert.ok(!fs.existsSync(t.out), step);
      assert.equal(t.trail().at(-1), "error:failed:error");
      // the couple hear of it only once the notes were opened, and then before there is a file
      assert.equal(
        t.sent.some((mail) => mail.to === COUPLE_EMAIL),
        step === "file",
      );
      assert.equal(
        t.said.includes("The couple have been emailed that their secret notes were opened."),
        step === "file",
      );
    }
  });

  test("recovery leave is only given once the record is written", async () => {
    const locked = { code: "notes_locked" };
    await assert.rejects(
      recoveryUnlock(1, async () => Promise.reject(new Error("down"))),
      /down/,
    );
    await assert.rejects(
      recoveryUnlock(1, async () => ({ event_id: 1 })),
      locked,
    );
    await assert.rejects(
      recoveryUnlock(1, async () => ({ id: 5, event_id: 2 })),
      locked,
    );
    assert.equal((await recoveryUnlock(1, async () => ({ id: 5, event_id: 1 }))).eventId, 1);
  });

  /** A refused run: nothing written, no couple mail, and the refusal on record. */
  async function refused(
    change: (t: Awaited<ReturnType<typeof setup>>) => void | Promise<void>,
    expected: string,
    input: Partial<RecoveryInput> = {},
  ) {
    const t = await setup();
    await change(t);
    const result = await t.service.recover({ ...t.input, ...input });
    assert.equal(result.ok, false, expected);
    assert.equal(t.trail().at(-1), expected);
    assert.match(t.trail()[0], /^request:started/);
    assert.ok(!t.audit().some((row) => row.step === "decrypt" && row.outcome === "started"), expected);
    assert.ok(!t.sent.some((mail) => mail.to === COUPLE_EMAIL), expected);
    if (input.outPath === undefined && !expected.includes("output_exists")) assert.ok(!fs.existsSync(t.out), expected);
    return t;
  }

  const user = (t: Awaited<ReturnType<typeof setup>>) => t.rows(USERS)[0];
  const event = (t: Awaited<ReturnType<typeof setup>>) => t.rows(EVENTS)[0];

  test("refuses a thin reason", async () => {
    for (const reason of ["", "   ", "lost", "aaaaaaaaaaaaaaaaaaaa", "\u200b".repeat(30)]) {
      await refused(() => {}, "reason:refused:reason_too_short", { reason });
    }
    await refused(() => {}, "reason:refused:reason_too_long", { reason: "abcdefgh ".repeat(60) });
  });

  test("refuses anyone but an active owner with a verified email, before any code is sent", async () => {
    const cases: [string, (t: Awaited<ReturnType<typeof setup>>) => void, Partial<RecoveryInput>?][] = [
      ["bad_admin_id", () => {}, { adminId: ADMIN_EMAIL }],
      ["admin_not_found", () => {}, { adminId: "Nobody01" }],
      ["admin_not_found", (t) => void (user(t).record_status = RecordStatus.DELETED)],
      ["admin_not_owner", () => {}, { adminId: "Couple01" }],
      ["admin_not_owner", (t) => void (user(t).roles = '["SYSTEM_R4"]')],
      ["admin_email_unverified", (t) => void (user(t).email_verified = 0)],
      ["admin_email_unverified", (t) => void (user(t).email = null)],
    ];
    for (const [detail, change, input] of cases) {
      const t = await refused(change, `admin:refused:${detail}`, input);
      assert.equal(t.sent.length, 0);
      // an email typed where the id goes is not kept
      assert.ok(!JSON.stringify(t.audit()).includes("admin@example.com") || detail !== "bad_admin_id");
    }
  });

  test("refuses a guestbook that is unknown, deleted, of a deleted couple, or without notes", async () => {
    await refused(() => {}, "event:refused:bad_event_id", { eventId: "1 OR 1" });
    await refused(() => {}, "event:refused:event_unknown", { eventId: "9" });
    await refused((t) => void (event(t).record_status = RecordStatus.DELETED), "event:refused:event_deleted");
    await refused(
      (t) => void (event(t).couple_email = deletedPlaceholder(1_700_000_000_000, "Couple01")),
      "event:refused:couple_account_deleted",
    );
    await refused(
      // only a deleted note and a removed guest's are left
      (t) =>
        void t.rows(MESSAGES).forEach((m) => {
          if (m.id === 1 || m.id === 3) m.private_text = null;
        }),
      "event:refused:no_secret_notes",
    );
  });

  test("refuses to write over a file, inside the project, or into a folder that isn't there", async () => {
    const existing = await refused((t) => fs.writeFileSync(t.out, "keep"), "output:refused:output_exists");
    assert.equal(fs.readFileSync(existing.out, "utf8"), "keep");

    const t = await setup();
    const linked = path.join(t.work, "link");
    fs.symlinkSync(t.projectDir, linked);
    const dangling = path.join(t.work, "dangling.csv");
    fs.symlinkSync(path.join(t.work, "nowhere"), dangling);
    for (const [outPath, detail] of [
      [path.join(t.projectDir, "notes.csv"), "output_inside_project"],
      [path.join(t.projectDir, "logs", "..notes.csv"), "output_inside_project"],
      [path.join(linked, "notes.csv"), "output_inside_project"],
      [path.join(t.projectDir.toUpperCase(), "notes.csv"), ""],
      [path.join(t.work, "none", "notes.csv"), "output_directory_missing"],
      [dangling, "output_exists"],
      [t.work, "output_exists"],
    ]) {
      const result = await t.service.recover({ ...t.input, outPath });
      assert.equal(result.ok, false, outPath);
      // a case-sensitive disk has no upper-cased twin of the folder to find
      if (detail) assert.equal(t.trail().at(-1), `output:refused:${detail}`, outPath);
    }
    assert.equal(t.sent.length, 0);
    assert.deepEqual(fs.readdirSync(t.projectDir), ["logs"]);
  });

  test("refuses a proof that is missing, too big or not a picture or PDF", async () => {
    await refused((t) => fs.rmSync(t.proofPath), "proof:refused:proof_missing");
    await refused(() => {}, "proof:refused:proof_not_a_file", { proofPath: os.tmpdir() });
    await refused((t) => fs.writeFileSync(t.proofPath, "GIF89a hello"), "proof:refused:proof_type");
    await refused((t) => fs.writeFileSync(t.proofPath, ""), "proof:refused:proof_type");
    const big = Buffer.alloc(MAX_PROOF_BYTES + 1);
    PROOF.copy(big);
    await refused((t) => fs.writeFileSync(t.proofPath, big), "proof:refused:proof_too_large");

    assert.equal(proofMime(PROOF), "image/jpeg");
    assert.equal(proofMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), "image/png");
    assert.equal(proofMime(Buffer.from("%PDF-1.7")), "application/pdf");
    assert.equal(proofMime(Buffer.from(" %PDF-1.7")), null);
    const exact = await setup();
    fs.writeFileSync(exact.proofPath, big.subarray(0, MAX_PROOF_BYTES));
    assert.equal((await exact.service.recover(exact.input)).ok, true);
  });

  test("takes five tries at the emailed code, for ten minutes, with no bypass", async () => {
    const wrong = await setup();
    wrong.typed.splice(0, 1, "111111", "000000", "", "123456", "654321");
    assert.equal((await wrong.service.recover(wrong.input)).ok, false);
    assert.deepEqual(wrong.trail().slice(3), [
      ...Array(4).fill("code_check:refused:wrong_code"),
      "code_check:refused:too_many_attempts",
    ]);
    assert.ok(!fs.existsSync(wrong.out));

    const second = await setup();
    second.typed.splice(0, 1, "000000", ` ${CODE} `);
    assert.equal((await second.service.recover(second.input)).ok, true);
    assert.ok(second.trail().includes("code_check:refused:wrong_code"));

    await refused(
      (t) =>
        void t.typed.splice(0, 1, () => {
          t.state.time += 10 * Time.MINUTE_MS + 1;
          return CODE;
        }),
      "code_check:refused:code_expired",
    );
    await refused((t) => void t.typed.splice(0, 1, null), "code_check:refused:cancelled");
    const unsent = await refused((t) => void (t.state.mailFails = () => true), "code_sent:failed:code_send_failed");
    assert.equal(unsent.typed.length, 1);
    assert.ok(!JSON.stringify(unsent.audit()).includes("refused admin"));
  });

  test("refuses when the note key is gone", async () => {
    const key = process.env[NOTE_KEY_ENV];
    const t = await setup();
    delete process.env[NOTE_KEY_ENV];
    try {
      // no key to seal the proof under: stopped, and on record
      await assert.rejects(t.service.recover(t.input), /no note key/);
      assert.equal(t.trail().at(-1), "error:failed:error");
      assert.ok(!fs.existsSync(t.out));
    } finally {
      process.env[NOTE_KEY_ENV] = key;
    }
  });

  test("looks again after the code: a role taken away or a couple gone in the meantime stops it", async () => {
    for (const [change, expected] of [
      [(t) => void (user(t).roles = "[]"), "admin:refused:admin_not_owner"],
      [
        (t) => void (event(t).couple_email = deletedPlaceholder(1_700_000_000_000, "Couple01")),
        "event:refused:couple_account_deleted",
      ],
    ] as [(t: Awaited<ReturnType<typeof setup>>) => void, string][]) {
      await refused(
        (t) =>
          void t.typed.splice(0, 1, () => {
            change(t);
            return CODE;
          }),
        expected,
      );
    }
  });

  test("says so when no note opens, and when only some do", async () => {
    const none = await setup();
    for (const m of none.rows(MESSAGES)) if (m.private_text) m.private_text = sealNote("x", 9, 9);
    const failed = await none.service.recover(none.input);
    assert.equal(failed.ok, false);
    assert.equal(none.trail().at(-1), "decrypt:failed:no_note_opened");
    assert.ok(!fs.existsSync(none.out));
    assert.equal(none.sent.length, 1);

    const some = await setup();
    some.rows(MESSAGES)[2].private_text = sealNote("x", 9, 9);
    assert.match((await some.service.recover(some.input)).message, /Recovered 1 .*1 could not be opened/);
    assert.ok(fs.readFileSync(some.out, "utf8").includes("(can't be opened)"));
    const done = some.audit().find((row) => row.step === "decrypt" && row.outcome === "ok")!;
    assert.deepEqual([done.note_count, done.message_ids, done.detail], [1, "[1]", "unreadable: 1"]);
  });

  test("warns the admin, and records it, when the couple can't be told", async () => {
    const t = await setup();
    t.state.mailFails = (mail) => mail.to === COUPLE_EMAIL;
    const result = await t.service.recover(t.input);
    assert.equal(result.ok, true);
    assert.match(result.warning!, /could NOT be emailed/);
    assert.deepEqual(t.trail().slice(-2), ["notice:failed:mail_failed", "file:ok"]);
    assert.ok(fs.existsSync(t.out));
  });

  test("the couple are told before there is a file", async () => {
    const t = await setup();
    let there: boolean | undefined;
    t.state.mailFails = (mail) => {
      if (mail.to === COUPLE_EMAIL) there = fs.existsSync(t.out);
      return false;
    };
    assert.equal((await t.service.recover(t.input)).ok, true);
    assert.equal(there, false);
  });

  test("a notice that can't be audited still gives the file, and says where it is", async () => {
    for (const mailDown of [false, true]) {
      const t = await setup();
      t.state.mailFails = (mail) => mailDown && mail.to === COUPLE_EMAIL;
      t.failing.when = (table, row) => table === AUDIT && row.step === "notice";
      const result = await t.service.recover(t.input);
      assert.equal(result.ok, true, result.message);
      assert.ok(fs.existsSync(t.out));
      assert.ok(result.message.includes(t.out) && /delete it/.test(result.message));
      assert.match(result.warning!, /could NOT be recorded/);
      assert.equal(/could NOT be emailed/.test(result.warning!), mailDown);
    }
  });

  test("says so when a file that couldn't be audited couldn't be removed either", async () => {
    const t = await setup();
    t.failing.when = (table, row) => table === AUDIT && row.step === "file" && row.outcome === "ok";
    const unlink = mock.method(fs, "unlinkSync", () => {
      throw new Error("busy");
    });
    try {
      await assert.rejects(t.service.recover(t.input), /Insert failed/);
    } finally {
      unlink.mock.restore();
    }
    assert.ok(fs.existsSync(t.out));
    assert.ok(t.said.some((line) => line.includes(t.out) && line.includes("Delete it now")));
  });
});

describe("Stored proof of consent", () => {
  async function recovered() {
    const t = await setup();
    const first = await t.service.recover(t.input);
    assert.equal(first.ok, true, first.message);
    t.typed.push(CODE);
    t.sent.length = 0;
    const exported = path.join(t.work, "proof-again.jpg");
    const input = { sourceRequestId: first.requestId, adminId: ADMIN_ID, reason: REASON, outPath: exported };
    const since = t.audit().length;
    return { ...t, first, exported, export: input, after: () => t.trail().slice(since) };
  }

  test("an owner gets it back with another emailed code, and that is recorded", async () => {
    const t = await recovered();
    // the guestbook may be gone by then
    t.rows(EVENTS)[0].record_status = RecordStatus.DELETED;
    const result = await t.service.exportProof(t.export);
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(fs.readFileSync(t.exported), PROOF);
    assert.equal(fs.statSync(t.exported).mode & 0o777, 0o600);
    const source = `export proof of ${t.first.requestId}`;
    assert.deepEqual(t.after(), [
      `request:started:${source}`,
      "code_sent:ok",
      "code_check:ok",
      `proof_export:started:${source}`,
      `proof_export:ok:${source}`,
    ]);
    assert.equal(t.audit().at(-1)!.event_id, 1);
    assert.deepEqual(
      t.sent.map((mail) => mail.to),
      [ADMIN_EMAIL],
    );
  });

  test("refuses the same people and paths, unknown references and an altered proof", async () => {
    const t = await recovered();
    const run = async (input: Partial<typeof t.export>, expected: string) => {
      const result = await t.service.exportProof({ ...t.export, ...input });
      assert.equal(result.ok, false, expected);
      assert.equal(t.trail().at(-1), expected);
      assert.ok(!fs.existsSync(t.exported), expected);
    };
    await run({ reason: "why" }, "reason:refused:reason_too_short");
    await run({ adminId: "Couple01" }, "admin:refused:admin_not_owner");
    await run({ sourceRequestId: "nonsense" }, "proof:refused:record_not_found");
    await run({ sourceRequestId: "11111111-1111-4111-8111-111111111111" }, "proof:refused:record_not_found");
    await run({ outPath: path.join(t.projectDir, "p.jpg") }, "output:refused:output_inside_project");
    assert.equal(t.sent.length, 0);

    t.typed.splice(0, 1, null);
    await run({}, "code_check:refused:cancelled");

    const row = t.audit().find((r) => r.step === "proof")!;
    row.proof_blob = sealProof(Buffer.from("%PDF-swapped"), { requestId: t.first.requestId, eventId: 1 });
    t.typed.push(CODE);
    t.state.time += Time.MINUTE_MS;
    await run({}, "proof_export:failed:proof_unreadable");
  });
});

describe("The recovery audit is insert-only, and nothing serves the tool", () => {
  const SRC = fileURLToPath(new URL("..", import.meta.url));
  const sources = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return sources(full);
      return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [full] : [];
    });
  const files = sources(SRC).map((file) => ({ name: path.relative(SRC, file), source: fs.readFileSync(file, "utf8") }));

  test("only the audit writer touches the table, and it only inserts and reads", () => {
    const users = files
      .filter(({ source }) => /GUESTBOOK_NOTE_RECOVERY_TABLE|tb_guestbook_note_recovery/.test(source))
      .map(({ name }) => name)
      .sort();
    assert.deepEqual(users, [
      "guestbook/Guestbook.constants.ts",
      "guestbook/GuestbookRecovery.audit.ts",
      "migrations/20270101000000_create_guestbook_note_recovery.ts",
    ]);
    const writer = files.find(({ name }) => name === "guestbook/GuestbookRecovery.audit.ts")!.source;
    assert.deepEqual([...new Set([...writer.matchAll(/this\.db\.(\w+)/g)].map((m) => m[1]))], ["insert", "findOne"]);
    for (const { name, source } of files) {
      assert.doesNotMatch(source, /(UPDATE|DELETE FROM|TRUNCATE( TABLE)?)\s+tb_guestbook_note_recovery/i, name);
    }
  });

  test("no route, socket or bot imports the tool or the recovery service", () => {
    const importers = (pattern: RegExp) =>
      files
        .filter(({ source }) => pattern.test(source))
        .map(({ name }) => name)
        .sort();
    assert.deepEqual(importers(/from "[^"]*GuestbookRecovery\.service\.js"/), ["tools/recoverNotes.run.ts"]);
    assert.deepEqual(importers(/(from |import\()"[^"]*recoverNotes[^"]*"/), [
      "tools/recoverNotes.run.ts",
      "tools/recoverNotes.ts",
    ]);
  });
});
