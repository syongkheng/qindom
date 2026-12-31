import type { Knex } from "knex";

// The audit of the operator's recovery of a couple's secret notes (`src/tools`). One row per step of a run,
// only ever added: nothing updates or deletes them, account deletion included.
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_guestbook_note_recovery (
      id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      created_dt        BIGINT          NOT NULL,
      request_id        CHAR(36)        NOT NULL,
      step              VARCHAR(32)     NOT NULL,
      outcome           VARCHAR(16)     NOT NULL,
      detail            VARCHAR(255)    DEFAULT NULL,
      admin_user_id     BIGINT          DEFAULT NULL,
      admin_external_id CHAR(8)         CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
      admin_email       VARCHAR(255)    DEFAULT NULL,
      event_id          INT UNSIGNED    DEFAULT NULL,
      reason            VARCHAR(500)    DEFAULT NULL,
      couple_email_hash CHAR(64)        DEFAULT NULL,
      note_count        INT UNSIGNED    DEFAULT NULL,
      message_ids       TEXT            DEFAULT NULL,
      proof_sha256      CHAR(64)        DEFAULT NULL,
      proof_mime        VARCHAR(32)     DEFAULT NULL,
      proof_size        INT UNSIGNED    DEFAULT NULL,
      proof_blob        MEDIUMBLOB      DEFAULT NULL,
      output_path       VARCHAR(500)    DEFAULT NULL,
      os_user           VARCHAR(64)     DEFAULT NULL,
      PRIMARY KEY (id),
      KEY idx_guestbook_note_recovery_request (request_id),
      KEY idx_guestbook_note_recovery_event (event_id, created_dt)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

export async function down(knex: Knex): Promise<void> {
  const [rows] = await knex.raw(`SELECT 1 FROM tb_guestbook_note_recovery LIMIT 1`);
  if (rows.length > 0) {
    throw new Error("tb_guestbook_note_recovery holds audit records: a rollback does not drop them");
  }
  await knex.raw(`DROP TABLE tb_guestbook_note_recovery`);
}
