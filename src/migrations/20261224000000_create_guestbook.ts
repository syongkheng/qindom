import type { Knex } from "knex";

// Wedding digital guestbook. Each event belongs to the signed-in user who created it (`user_id`);
// an account can have several. Guests have no account: only the SHA-256 of their session token is stored. The join token and wall key are stored as
// issued because the organiser needs to see the QR / wall link again. Data is kept until the organiser
// deletes it (soft delete).
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_guestbook_event (
      id            INT UNSIGNED      NOT NULL AUTO_INCREMENT,
      user_id       BIGINT            NOT NULL,
      title         VARCHAR(100)      NOT NULL,
      table_count   SMALLINT UNSIGNED NOT NULL,
      is_open       TINYINT(1)        NOT NULL DEFAULT 0,
      is_paused     TINYINT(1)        NOT NULL DEFAULT 0,
      join_token    CHAR(48)          NOT NULL,
      wall_key      CHAR(48)          NOT NULL,
      record_status CHAR(1)           NOT NULL DEFAULT 'A',
      created_dt    BIGINT            NOT NULL,
      updated_dt    BIGINT            DEFAULT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uk_guestbook_event_join_token (join_token),
      UNIQUE KEY uk_guestbook_event_wall_key (wall_key),
      KEY idx_guestbook_event_owner (user_id, record_status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_guestbook_guest (
      id            INT UNSIGNED      NOT NULL AUTO_INCREMENT,
      event_id      INT UNSIGNED      NOT NULL,
      token_hash    CHAR(64)          NOT NULL,
      nickname      VARCHAR(20)       NOT NULL,
      table_no      SMALLINT UNSIGNED NOT NULL,
      avatar        VARCHAR(500)      NOT NULL,
      record_status CHAR(1)           NOT NULL DEFAULT 'A',
      created_dt    BIGINT            NOT NULL,
      updated_dt    BIGINT            DEFAULT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uk_guestbook_guest_token (token_hash),
      KEY idx_guestbook_guest_table (event_id, record_status, table_no),
      CONSTRAINT FK_tb_guestbook_guest_event FOREIGN KEY (event_id) REFERENCES tb_guestbook_event (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_guestbook_message (
      id            INT UNSIGNED      NOT NULL AUTO_INCREMENT,
      event_id      INT UNSIGNED      NOT NULL,
      guest_id      INT UNSIGNED      NOT NULL,
      public_text   VARCHAR(100)      DEFAULT NULL,
      private_text  VARCHAR(500)      DEFAULT NULL,
      is_hidden     TINYINT(1)        NOT NULL DEFAULT 0,
      record_status CHAR(1)           NOT NULL DEFAULT 'A',
      created_dt    BIGINT            NOT NULL,
      updated_dt    BIGINT            DEFAULT NULL,
      PRIMARY KEY (id),
      KEY idx_guestbook_message_event (event_id, record_status),
      KEY idx_guestbook_message_guest (guest_id, record_status),
      CONSTRAINT FK_tb_guestbook_message_event FOREIGN KEY (event_id) REFERENCES tb_guestbook_event (id),
      CONSTRAINT FK_tb_guestbook_message_guest FOREIGN KEY (guest_id) REFERENCES tb_guestbook_guest (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("tb_guestbook_message");
  await knex.schema.dropTableIfExists("tb_guestbook_guest");
  await knex.schema.dropTableIfExists("tb_guestbook_event");
}
