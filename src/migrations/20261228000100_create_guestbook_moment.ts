import type { Knex } from "knex";

// What a guestbook's screens have played, for replaying the day. No foreign key on `catcher_guest_id` (who
// caught the bouquet): an extra's row is deleted outright.
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_guestbook_moment (
      id               INT UNSIGNED NOT NULL AUTO_INCREMENT,
      event_id         INT UNSIGNED NOT NULL,
      cue              VARCHAR(16)  NOT NULL,
      catcher_guest_id INT UNSIGNED DEFAULT NULL,
      record_status    CHAR(1)      NOT NULL DEFAULT 'A',
      created_dt       BIGINT       NOT NULL,
      reported_dt      BIGINT       NOT NULL,
      PRIMARY KEY (id),
      KEY idx_guestbook_moment_event (event_id, created_dt),
      KEY idx_guestbook_moment_reported (event_id, reported_dt),
      CONSTRAINT FK_tb_guestbook_moment_event FOREIGN KEY (event_id) REFERENCES tb_guestbook_event (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("tb_guestbook_moment");
}
