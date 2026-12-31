import type { RecoveryOutcome, RecoveryStep } from "../../guestbook/Guestbook.types.js";

/** One step of an operator's recovery of secret notes. Rows are only ever added, never changed or removed. */
export interface ITB_GUESTBOOK_NOTE_RECOVERY {
  id?: number;
  created_dt: number;
  /** The same for every row of one run of the tool. */
  request_id: string;
  step: RecoveryStep;
  outcome: RecoveryOutcome;
  /** A fixed code saying why, or a short note. Never a note's words, a code or an address. */
  detail: string | null;
  admin_user_id: number | null;
  admin_external_id: string | null;
  admin_email: string | null;
  event_id: number | null;
  reason: string | null;
  couple_email_hash: string | null;
  note_count: number | null;
  /** JSON number[]: the messages whose secret notes these are. */
  message_ids: string | null;
  proof_sha256: string | null;
  proof_mime: string | null;
  proof_size: number | null;
  /** The proof of consent, sealed (`GuestbookRecovery.proof.ts`); only on the `proof` row. */
  proof_blob: Buffer | null;
  output_path: string | null;
  /** Who was signed in to the server. */
  os_user: string | null;
}
