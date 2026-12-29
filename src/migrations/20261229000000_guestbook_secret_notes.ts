import type { Knex } from "knex";
import { getNoteKey, NOTE_KEY_ENV } from "../guestbook/Guestbook.notes.js";

// Secret notes that only the couple can read. Every guestbook there was is test data and is deleted (the
// owner asked for this): none of them names a couple, and their notes are stored as plain text. Then each
// guestbook gets the couple's email and its creator's consent, and notes get room for their sealed form.
const GUESTBOOK_TABLES = ["tb_guestbook_moment", "tb_guestbook_message", "tb_guestbook_guest", "tb_guestbook_event"];

export async function up(knex: Knex): Promise<void> {
  // before anything is deleted: without the key no note could be saved afterwards
  if (!getNoteKey()) throw new Error(`${NOTE_KEY_ENV} must be 64 hex characters (openssl rand -hex 32)`);
  for (const table of GUESTBOOK_TABLES) await knex.raw(`DELETE FROM ${table}`);
  await knex.raw(`
    ALTER TABLE tb_guestbook_event
      ADD COLUMN couple_email    VARCHAR(255) NOT NULL,
      ADD COLUMN consent_dt      BIGINT       NOT NULL,
      ADD COLUMN consent_version VARCHAR(10)  NOT NULL,
      ADD KEY idx_guestbook_event_couple (couple_email, record_status)
  `);
  await knex.raw(`ALTER TABLE tb_guestbook_message MODIFY COLUMN private_text TEXT NULL`);
}

export async function down(knex: Knex): Promise<void> {
  // the sealed notes would not fit, and nothing before this could read them
  await knex.raw(`UPDATE tb_guestbook_message SET private_text = NULL`);
  await knex.raw(`ALTER TABLE tb_guestbook_message MODIFY COLUMN private_text VARCHAR(500) DEFAULT NULL`);
  await knex.raw(`
    ALTER TABLE tb_guestbook_event
      DROP KEY idx_guestbook_event_couple,
      DROP COLUMN couple_email,
      DROP COLUMN consent_dt,
      DROP COLUMN consent_version
  `);
}
