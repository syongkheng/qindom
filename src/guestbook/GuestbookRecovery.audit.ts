import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import type { ITB_GUESTBOOK_NOTE_RECOVERY } from "../models/databases/tb_guestbook_note_recovery.js";
import { GUESTBOOK_NOTE_RECOVERY_TABLE } from "./Guestbook.constants.js";
import { RecoveryOutcome, RecoveryStep } from "./Guestbook.types.js";

// The only door to the recovery audit: rows are added and read, never changed or removed (test-enforced).

/** Column widths (migration 20270101000000): longer values are cut, so that a row is never refused. */
const DETAIL_MAX = 255;
const REASON_MAX = 500;
const PATH_MAX = 500;
const EMAIL_MAX = 255;
const OS_USER_MAX = 64;

export type RecoveryAuditRow = Partial<ITB_GUESTBOOK_NOTE_RECOVERY>;

/** By code points, as MySQL counts a VARCHAR. */
const cut = (value: string | null | undefined, max: number) =>
  value == null ? (value ?? null) : Array.from(value).slice(0, max).join("");

/** One run of the tool. What is known about it so far goes on every row written from then on. */
export class RecoveryAudit {
  private known: RecoveryAuditRow = {};

  constructor(
    private readonly db: KnexSqlUtilities,
    readonly requestId: string,
    private readonly now: () => number,
  ) {}

  note(facts: RecoveryAuditRow): void {
    this.known = { ...this.known, ...facts };
  }

  /** Throws when the row could not be written: nothing may go on without it. */
  async add(step: RecoveryStep, outcome: RecoveryOutcome, extra: RecoveryAuditRow = {}): Promise<RecoveryAuditRow> {
    const row = { ...this.known, ...extra };
    return this.db.insert<ITB_GUESTBOOK_NOTE_RECOVERY>(GUESTBOOK_NOTE_RECOVERY_TABLE, {
      ...row,
      detail: cut(row.detail, DETAIL_MAX),
      reason: cut(row.reason, REASON_MAX),
      output_path: cut(row.output_path, PATH_MAX),
      admin_email: cut(row.admin_email, EMAIL_MAX),
      os_user: cut(row.os_user, OS_USER_MAX),
      request_id: this.requestId,
      step,
      outcome,
      created_dt: this.now(),
    });
  }

  /** The stored proof of consent of an earlier run. */
  async findProof(requestId: string): Promise<ITB_GUESTBOOK_NOTE_RECOVERY | undefined> {
    return this.db.findOne<ITB_GUESTBOOK_NOTE_RECOVERY>(GUESTBOOK_NOTE_RECOVERY_TABLE, {
      request_id: requestId,
      step: RecoveryStep.PROOF,
      outcome: RecoveryOutcome.OK,
    });
  }
}
