import crypto from "crypto";
import fs from "fs";
import path from "path";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { AA_AUTH_USER_TABLE } from "../auth/AuthSession.service.js";
import { parseRoles, Roles } from "../auth/Permission.js";
import { CodeSubject, EMAILED_CODE_TTL_MINUTES, EmailedCodeOptions, EmailedCodes } from "../auth/EmailedCodes.js";
import { isDeletedPlaceholder } from "../auth/AccountDeletion.placeholder.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { EXTERNAL_ID_PATTERN } from "../utils/ExternalIdUtilities.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { charLength } from "../utils/StructuralValidationUtilities.js";
import type { MailOptions } from "../utils/MailerUtilities.js";
import { logger } from "../utils/logging/Logger.js";
import { maskEmail } from "../utils/logging/LogSanitizer.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import type { ITB_AA_AUTH_USER } from "../models/databases/tb_aa_auth_user.js";
import type { ITB_GUESTBOOK_EVENT } from "../models/databases/tb_guestbook_event.js";
import { GUESTBOOK_EVENT_TABLE } from "./Guestbook.constants.js";
import { GuestbookContents, guestbookContents, toAdminMessages, toGuestbookCsv } from "./GuestbookAdmin.service.js";
import { getNoteKey, recoveryUnlock } from "./Guestbook.notes.js";
import { recoveryCodeMail, recoveryNoticeMail } from "./Guestbook.emailTemplate.js";
import { RecoveryAudit } from "./GuestbookRecovery.audit.js";
import { MAX_PROOF_BYTES, openProof, proofMime, proofSha256, sealProof } from "./GuestbookRecovery.proof.js";
import { cleanText } from "./Guestbook.validator.js";
import { RecoveryOutcome, RecoveryStep } from "./Guestbook.types.js";

// The operator's recovery of a couple's secret notes, run by hand on the server (`src/tools/recoverNotes.ts`);
// nothing over HTTP or Telegram reaches it. Every step and every refusal is written to the audit first or as it
// happens, and a note is opened only after the row that says so is in (`recoveryUnlock`).

export const MIN_REASON_LENGTH = 15;
export const MAX_REASON_LENGTH = 500;
const MIN_REASON_DISTINCT_CHARACTERS = 5;
const MAX_OUTPUT_PATH_LENGTH = 500;
/** Read and write for the person running the tool, nothing for anyone else. */
const PRIVATE_FILE_MODE = 0o600;
const EVENT_ID_PATTERN = /^[1-9]\d{0,8}$/;
const REQUEST_ID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const LOG_TAG = "GuestbookRecovery";

/** What `EmailedCodes.use` throws, as the audit names it. */
const CODE_FAILURES: Record<string, string> = {
  invalid_step_up_code: "wrong_code",
  code_expired: "code_expired",
  max_verify_attempts: "too_many_attempts",
};

export interface RecoveryInput {
  eventId: string;
  /** The external id of the admin's own account. */
  adminId: string;
  reason: string;
  proofPath: string;
  outPath: string;
}

export interface ProofExportInput {
  /** The reference of the recovery whose proof of consent is wanted. */
  sourceRequestId: string;
  adminId: string;
  reason: string;
  outPath: string;
}

export interface RecoveryDeps {
  sendMail: (mail: MailOptions) => Promise<void>;
  /** Asks the admin; null when they gave up. */
  prompt: (question: string) => Promise<string | null>;
  say: (line: string) => void;
  /** The project's folder: nothing is written inside it (a deploy would wipe it, or ship it). */
  projectDir: string;
  osUser: string | null;
  now?: () => number;
  requestId?: () => string;
  generateCode?: EmailedCodeOptions["generateCode"];
}

export interface RecoveryResult {
  ok: boolean;
  requestId: string;
  message: string;
  /** Something that went wrong after the file was written, which the admin must act on. */
  warning?: string;
}

interface Refusal {
  refused: RecoveryStep;
  outcome: RecoveryOutcome;
  detail: string;
  message: string;
}

interface Done {
  message: string;
  warning?: string;
}

const refuse = (
  refused: RecoveryStep,
  detail: string,
  message: string,
  outcome: RecoveryOutcome = RecoveryOutcome.REFUSED,
): Refusal => ({ refused, detail, message, outcome });

const isRefusal = (value: unknown): value is Refusal =>
  typeof value === "object" && value !== null && "refused" in value;

interface Admin {
  id: number;
  externalId: string;
  email: string;
}

interface RecoverableBook {
  event: Pick<ITB_GUESTBOOK_EVENT, "id" | "title" | "couple_email">;
  contents: GuestbookContents;
  /** The messages with a secret note, as the couple's export would include them. */
  noteIds: number[];
}

function reasonProblem(reason: string): Refusal | null {
  const length = charLength(reason);
  if (length < MIN_REASON_LENGTH || new Set(reason).size < MIN_REASON_DISTINCT_CHARACTERS) {
    return refuse(
      RecoveryStep.REASON,
      "reason_too_short",
      `Say why in at least ${MIN_REASON_LENGTH} characters (--reason).`,
    );
  }
  if (length > MAX_REASON_LENGTH) {
    return refuse(RecoveryStep.REASON, "reason_too_long", `Keep --reason under ${MAX_REASON_LENGTH} characters.`);
  }
  return null;
}

/** Case is ignored: the Mac's disk does, and refusing too much is the safe side. */
function isInside(folder: string, file: string): boolean {
  const relative = path.relative(folder.toLowerCase(), file.toLowerCase());
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const exists = (file: string): boolean => {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
};

/** A new file, outside the project, in a folder that is there. */
function outputProblem(out: string, projectDir: string): Refusal | null {
  const no = (detail: string, message: string) => refuse(RecoveryStep.OUTPUT, detail, message);
  if (charLength(out) > MAX_OUTPUT_PATH_LENGTH) return no("output_path_too_long", "The --out path is too long.");
  let folder: string;
  try {
    folder = fs.realpathSync.native(path.dirname(out));
    if (!fs.statSync(folder).isDirectory()) throw new Error("not a folder");
  } catch {
    return no("output_directory_missing", "The folder of --out doesn't exist.");
  }
  if (isInside(fs.realpathSync.native(projectDir), path.join(folder, path.basename(out)))) {
    return no("output_inside_project", "--out is inside the project folder, which a deploy wipes. Pick another.");
  }
  if (exists(out)) return no("output_exists", "A file is already at --out. Nothing is overwritten.");
  return null;
}

interface Proof {
  file: Buffer;
  mime: string;
  sha256: string;
}

function readProof(proofPath: string): Proof | Refusal {
  const no = (detail: string, message: string) => refuse(RecoveryStep.PROOF, detail, message);
  const tooLarge = () => no("proof_too_large", `The proof is over ${MAX_PROOF_BYTES / 1024 / 1024} MB.`);
  let file: Buffer;
  try {
    const stats = fs.statSync(proofPath);
    if (!stats.isFile()) return no("proof_not_a_file", "--proof is not a file.");
    if (stats.size > MAX_PROOF_BYTES) return tooLarge();
    file = fs.readFileSync(proofPath);
  } catch {
    return no("proof_missing", "The --proof file can't be read.");
  }
  if (file.length > MAX_PROOF_BYTES) return tooLarge();
  const mime = proofMime(file);
  if (!mime) return no("proof_type", "The proof must be a JPEG, PNG or PDF file.");
  return { file, mime, sha256: proofSha256(file) };
}

/** Never over an existing file, and readable by nobody else from the first byte. */
function writePrivate(file: string, data: string | Buffer): void {
  const handle = fs.openSync(file, "wx", PRIVATE_FILE_MODE);
  try {
    fs.fchmodSync(handle, PRIVATE_FILE_MODE);
    fs.writeFileSync(handle, data);
  } catch (error) {
    fs.unlinkSync(file);
    throw error;
  } finally {
    fs.closeSync(handle);
  }
}

export class GuestbookRecoveryService {
  private readonly now: () => number;
  private readonly newRequestId: () => string;
  private readonly codes: EmailedCodes;

  constructor(
    private db: KnexSqlUtilities,
    private deps: RecoveryDeps,
  ) {
    this.now = deps.now ?? Date.now;
    this.newRequestId = deps.requestId ?? (() => crypto.randomUUID());
    // no bypass code, in dev either
    this.codes = new EmailedCodes(LOG_TAG, { devBypass: false, now: this.now, generateCode: deps.generateCode });
  }

  /** Tells the couple, then writes the guestbook's export, secret notes opened, to `outPath`. */
  async recover(input: RecoveryInput): Promise<RecoveryResult> {
    const eventId = EVENT_ID_PATTERN.test(input.eventId) ? Number(input.eventId) : null;
    const reason = cleanText(input.reason);
    const out = path.resolve(input.outPath);
    return this.run(
      { adminId: input.adminId, eventId, reason, out, detail: "recover notes" },
      async (audit): Promise<Done | Refusal> => {
        const badReason = reasonProblem(reason);
        if (badReason) return badReason;
        const admin = await this.checkAdmin(audit, input.adminId);
        if (isRefusal(admin)) return admin;
        if (eventId === null) return refuse(RecoveryStep.EVENT, "bad_event_id", "--event must be the guestbook's id.");
        const book = await this.checkBook(audit, eventId);
        if (isRefusal(book)) return book;
        const badOutput = outputProblem(out, this.deps.projectDir);
        if (badOutput) return badOutput;
        const proof = readProof(path.resolve(input.proofPath));
        if (isRefusal(proof)) return proof;

        const stored = { proof_sha256: proof.sha256, proof_mime: proof.mime, proof_size: proof.file.length };
        const proofBlob = sealProof(proof.file, { requestId: audit.requestId, eventId });
        audit.note(stored);
        await audit.add(RecoveryStep.PROOF, RecoveryOutcome.OK, { proof_blob: proofBlob });

        const unconfirmed = await this.confirm(
          audit,
          admin,
          { key: `${admin.id}:${eventId}`, boundTo: [admin.email, proof.sha256, out] },
          (code) =>
            recoveryCodeMail(
              admin.email,
              { action: "recover the secret notes", eventId, title: book.event.title, reason },
              code,
              EMAILED_CODE_TTL_MINUTES,
            ),
        );
        if (unconfirmed) return unconfirmed;

        // minutes may have passed: the role, the guestbook and the couple's account are looked at again
        const still = await this.checkAdmin(audit, input.adminId);
        if (isRefusal(still)) return still;
        const current = await this.checkBook(audit, eventId);
        if (isRefusal(current)) return current;
        return this.openAndWrite(audit, current, out);
      },
    );
  }

  /** Writes the proof of consent stored by an earlier recovery to `outPath`. */
  async exportProof(input: ProofExportInput): Promise<RecoveryResult> {
    const reason = cleanText(input.reason);
    const out = path.resolve(input.outPath);
    const source = input.sourceRequestId.trim().toLowerCase();
    const known = REQUEST_ID_PATTERN.test(source);
    const detail = known ? `export proof of ${source}` : "export proof";
    return this.run(
      { adminId: input.adminId, eventId: null, reason, out, detail },
      async (audit): Promise<Done | Refusal> => {
        const badReason = reasonProblem(reason);
        if (badReason) return badReason;
        const admin = await this.checkAdmin(audit, input.adminId);
        if (isRefusal(admin)) return admin;
        const row = known ? await audit.findProof(source) : undefined;
        if (!row?.proof_blob || !row.proof_sha256 || row.event_id === null) {
          return refuse(RecoveryStep.PROOF, "record_not_found", "No stored proof under that reference.");
        }
        const eventId = row.event_id;
        audit.note({
          event_id: eventId,
          proof_sha256: row.proof_sha256,
          proof_mime: row.proof_mime,
          proof_size: row.proof_size,
        });
        const badOutput = outputProblem(out, this.deps.projectDir);
        if (badOutput) return badOutput;

        // the guestbook may be gone by now; the proof is kept all the same
        const event = await this.db.findOne<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, { id: eventId }, ["title"]);
        const unconfirmed = await this.confirm(
          audit,
          admin,
          { key: `${admin.id}:proof:${source}`, boundTo: [admin.email, row.proof_sha256, out] },
          (code) =>
            recoveryCodeMail(
              admin.email,
              { action: "export a stored proof of consent", eventId, title: event?.title ?? "", reason },
              code,
              EMAILED_CODE_TTL_MINUTES,
            ),
        );
        if (unconfirmed) return unconfirmed;
        const still = await this.checkAdmin(audit, input.adminId);
        if (isRefusal(still)) return still;

        await audit.add(RecoveryStep.PROOF_EXPORT, RecoveryOutcome.STARTED, { detail });
        let file: Buffer;
        try {
          file = openProof(row.proof_blob, { requestId: source, eventId });
          if (proofSha256(file) !== row.proof_sha256) throw new Error("hash mismatch");
        } catch {
          return refuse(
            RecoveryStep.PROOF_EXPORT,
            "proof_unreadable",
            "The stored proof can't be opened (altered, or the note key has changed).",
            RecoveryOutcome.FAILED,
          );
        }
        const written = await this.write(audit, RecoveryStep.PROOF_EXPORT, out, file, detail);
        if (written) return written;
        return { message: `The proof (${row.proof_mime}) is at ${out}, readable by you only. Delete it after use.` };
      },
    );
  }

  /** One run: the attempt is on record before anything is looked up, and so is how it ended. */
  private async run(
    request: { adminId: string; eventId: number | null; reason: string; out: string; detail: string },
    work: (audit: RecoveryAudit) => Promise<Done | Refusal>,
  ): Promise<RecoveryResult> {
    const requestId = this.newRequestId();
    const audit = new RecoveryAudit(this.db, requestId, this.now);
    audit.note({
      // only what has the shape of an id: something else typed there (an email) isn't kept
      admin_external_id: EXTERNAL_ID_PATTERN.test(request.adminId) ? request.adminId : null,
      event_id: request.eventId,
      reason: request.reason,
      output_path: request.out,
      os_user: this.deps.osUser,
    });
    await audit.add(RecoveryStep.REQUEST, RecoveryOutcome.STARTED, { detail: request.detail });
    this.deps.say(`Reference: ${requestId}`);
    try {
      const result = await work(audit);
      if (!isRefusal(result)) return { ok: true, requestId, ...result };
      await audit.add(result.refused, result.outcome, { detail: result.detail });
      return { ok: false, requestId, message: result.message };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      await audit
        .add(RecoveryStep.ERROR, RecoveryOutcome.FAILED, { detail: typeof code === "string" ? code : "error" })
        .catch((failure) => logger.error(LOG_TAG, `The failure could not be audited: ${toMessage(failure)}`));
      throw error;
    }
  }

  /** An account that is there, is an owner (by its row, not a token) and has proven its email. */
  private async checkAdmin(audit: RecoveryAudit, externalId: string): Promise<Admin | Refusal> {
    const no = (detail: string, message: string) => refuse(RecoveryStep.ADMIN, detail, message);
    if (!EXTERNAL_ID_PATTERN.test(externalId)) {
      return no("bad_admin_id", "--admin must be the 8-character user id of your own account.");
    }
    const user = await this.db.findOne<ITB_AA_AUTH_USER>(
      AA_AUTH_USER_TABLE,
      { external_id: externalId, record_status: RecordStatus.ACTIVE },
      ["id", "email", "email_verified", "roles"],
    );
    if (!user) return no("admin_not_found", "No active account has that user id.");
    audit.note({ admin_user_id: user.id });
    if (!parseRoles(user.roles).includes(Roles.OWNER)) return no("admin_not_owner", "That account is not an owner.");
    if (user.email_verified !== 1 || !user.email) {
      return no("admin_email_unverified", "That account has no verified email to send the code to.");
    }
    const email = user.email.trim().toLowerCase();
    audit.note({ admin_email: email });
    return { id: user.id!, externalId, email };
  }

  /** A guestbook that is there, whose couple have not deleted their account, with a secret note to open. */
  private async checkBook(audit: RecoveryAudit, eventId: number): Promise<RecoverableBook | Refusal> {
    const no = (detail: string, message: string) => refuse(RecoveryStep.EVENT, detail, message);
    const event = await this.db.findOne<ITB_GUESTBOOK_EVENT>(GUESTBOOK_EVENT_TABLE, { id: eventId }, [
      "id",
      "title",
      "couple_email",
      "record_status",
    ]);
    if (!event) return no("event_unknown", "There is no such guestbook.");
    if (event.record_status !== RecordStatus.ACTIVE) return no("event_deleted", "That guestbook has been deleted.");
    if (isDeletedPlaceholder(event.couple_email)) {
      return no(
        "couple_account_deleted",
        "The couple deleted their account and were promised that the notes can never be opened again.",
      );
    }
    audit.note({ couple_email_hash: sha256Hex(event.couple_email) });
    const contents = await guestbookContents(this.db, eventId);
    const noteIds = toAdminMessages(contents, null)
      .filter((message) => message.hasPrivateText)
      .map((message) => message.id);
    if (noteIds.length === 0) return no("no_secret_notes", "That guestbook has no secret notes.");
    return { event, contents, noteIds };
  }

  /** Emails the admin a code and waits for it. Null once the right one was typed. */
  private async confirm(
    audit: RecoveryAudit,
    admin: Admin,
    subject: CodeSubject,
    mail: (code: string) => MailOptions,
  ): Promise<Refusal | null> {
    if (!getNoteKey()) {
      return refuse(RecoveryStep.CODE_SENT, "no_note_key", "The note key is missing from the settings.");
    }
    try {
      await this.codes.send(subject, admin.externalId, (code) => this.deps.sendMail(mail(code)));
    } catch {
      return refuse(
        RecoveryStep.CODE_SENT,
        "code_send_failed",
        "The code could not be emailed. Nothing was opened.",
        RecoveryOutcome.FAILED,
      );
    }
    await audit.add(RecoveryStep.CODE_SENT, RecoveryOutcome.OK);
    this.deps.say(
      `A 6-digit code was emailed to ${maskEmail(admin.email)}. It works for ${EMAILED_CODE_TTL_MINUTES} minutes.`,
    );
    for (;;) {
      const code = await this.deps.prompt("Code: ");
      if (code === null) return refuse(RecoveryStep.CODE_CHECK, "cancelled", "Cancelled. Nothing was opened.");
      try {
        this.codes.use(subject, code.trim());
        break;
      } catch (error) {
        const detail = CODE_FAILURES[(error as { code?: string }).code ?? ""];
        if (!detail) throw error;
        if (detail !== CODE_FAILURES.invalid_step_up_code) {
          return refuse(RecoveryStep.CODE_CHECK, detail, `${toMessage(error)} Nothing was opened.`);
        }
        await audit.add(RecoveryStep.CODE_CHECK, RecoveryOutcome.REFUSED, { detail });
        this.deps.say("That code isn't right.");
      }
    }
    await audit.add(RecoveryStep.CODE_CHECK, RecoveryOutcome.OK);
    return null;
  }

  private async openAndWrite(
    audit: RecoveryAudit,
    { event, contents, noteIds }: RecoverableBook,
    out: string,
  ): Promise<Done | Refusal> {
    // the row first: if it can't be written this throws, and nothing is opened
    const unlock = await recoveryUnlock(event.id!, () =>
      audit.add(RecoveryStep.DECRYPT, RecoveryOutcome.STARTED, {
        note_count: noteIds.length,
        message_ids: JSON.stringify(noteIds),
      }),
    );
    const messages = toAdminMessages(contents, unlock);
    const opened = messages.filter((m) => m.hasPrivateText && !m.noteUnreadable).map((m) => m.id);
    if (opened.length === 0) {
      return refuse(
        RecoveryStep.DECRYPT,
        "no_note_opened",
        "None of the notes could be opened (has the note key changed?). Nothing was written.",
        RecoveryOutcome.FAILED,
      );
    }
    const unreadable = noteIds.length - opened.length;
    await audit.add(RecoveryStep.DECRYPT, RecoveryOutcome.OK, {
      note_count: opened.length,
      message_ids: JSON.stringify(opened),
      detail: unreadable ? `unreadable: ${unreadable}` : null,
    });

    // before there is a file: a run that is killed can't leave one that the couple were never told of
    const warning = await this.tellCouple(audit, event);
    const written = await this.write(audit, RecoveryStep.FILE, out, toGuestbookCsv(messages));
    if (written) return written;
    return {
      message: [
        `Recovered ${opened.length} secret note(s)${unreadable ? `; ${unreadable} could not be opened` : ""}.`,
        `The export is at ${out}, readable by you only.`,
        "Hand it to the couple over a private channel, then delete it, and your copy of the proof.",
      ].join("\n"),
      ...(warning && { warning }),
    };
  }

  /** Writes a file that only its owner reads; taken back if that it was written can't be recorded. */
  private async write(
    audit: RecoveryAudit,
    step: RecoveryStep,
    out: string,
    data: string | Buffer,
    detail?: string,
  ): Promise<Refusal | null> {
    try {
      writePrivate(out, data);
    } catch {
      return refuse(step, "write_failed", "The file could not be written.", RecoveryOutcome.FAILED);
    }
    try {
      await audit.add(step, RecoveryOutcome.OK, { ...(detail && { detail }) });
    } catch (error) {
      try {
        fs.unlinkSync(out);
        this.deps.say("No file was kept: that it was written could not be recorded.");
      } catch {
        this.deps.say(`A file is at ${out}, not recorded as written, and it could not be removed. Delete it now.`);
      }
      throw error;
    }
    return null;
  }

  /**
   * Emails the couple and records that. Neither a mail that fails nor a row that can't be added stops the
   * recovery: the warning returned says what the admin has to know.
   */
  private async tellCouple(audit: RecoveryAudit, event: RecoverableBook["event"]): Promise<string | null> {
    let told = true;
    try {
      await this.deps.sendMail(recoveryNoticeMail(event.couple_email, event.title, this.now(), audit.requestId));
    } catch {
      told = false;
    }
    const problems = told ? [] : ["The couple could NOT be emailed that their notes were opened. Tell them yourself."];
    if (told) this.deps.say("The couple have been emailed that their secret notes were opened.");
    try {
      await (told
        ? audit.add(RecoveryStep.NOTICE, RecoveryOutcome.OK)
        : audit.add(RecoveryStep.NOTICE, RecoveryOutcome.FAILED, { detail: "mail_failed" }));
      if (!told) problems.push("This is recorded.");
    } catch (error) {
      logger.error(LOG_TAG, `The notice could not be audited: ${toMessage(error)}`);
      problems.push("Whether they were told could NOT be recorded.");
    }
    return problems.join(" ") || null;
  }
}
