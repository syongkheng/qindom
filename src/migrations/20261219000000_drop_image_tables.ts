import type { Knex } from "knex";

// Photo storage (the Telegram-backed /img upload) and itinerary photo attachments were removed. Their
// two tables go with them, and the Telegram log toggles for the 'file' module key are cleared since it
// no longer exists in TelegramLogModules.ts. tb_tg_stats_whitelist stays: log alerts use it.
//
// down() only recreates the empty tables (schemas from 20260101000000_initial_schema plus
// 20261126000200's created_by_id) — the dropped data isn't recoverable.
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`DROP TABLE IF EXISTS tb_travel_agenda_file`);
  await knex.raw(`DROP TABLE IF EXISTS tb_tg_image`);

  await knex.raw(`DELETE FROM tb_telegram_log_subscription WHERE module_key = 'file'`);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_tg_image (
      id               BIGINT       NOT NULL AUTO_INCREMENT,
      short_code       VARCHAR(16)  NOT NULL,
      uuid             VARCHAR(36)  DEFAULT NULL,
      telegram_file_id VARCHAR(256) NOT NULL,
      mime_type        VARCHAR(128) DEFAULT NULL,
      file_name        VARCHAR(512) DEFAULT NULL,
      size_in_bytes    BIGINT       DEFAULT NULL,
      created_by_id    BIGINT       NULL,
      created_dt       BIGINT       NOT NULL,
      record_status    CHAR(1)      NOT NULL DEFAULT 'A',
      PRIMARY KEY (id),
      UNIQUE KEY uq_tg_image_short_code (short_code),
      UNIQUE KEY uq_tg_image_uuid       (uuid),
      KEY idx_tg_image_created_by_id (created_by_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_travel_agenda_file (
      id             INT          NOT NULL AUTO_INCREMENT,
      uuid           VARCHAR(36)  NOT NULL,
      agenda_item_id INT          NOT NULL,
      tg_short_code  VARCHAR(16)  NOT NULL,
      name           VARCHAR(255) DEFAULT NULL,
      mime_type      VARCHAR(100) DEFAULT NULL,
      size_in_bytes  INT          DEFAULT NULL,
      created_dt     BIGINT       NOT NULL,
      record_status  VARCHAR(1)   NOT NULL DEFAULT 'A',
      PRIMARY KEY (id),
      UNIQUE KEY uq_uuid (uuid)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}
