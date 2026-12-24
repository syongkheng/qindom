import type { Knex } from "knex";

// Twofold (`couple` module): one wedding per account, its seating tables, guest parties, append-only RSVP
// submissions, usher stations, add-on orders and "notify me" interest. See src/couple/README.md.
// - User-chosen unique values (slug, phone, domain, one wedding per user, interest) use a VIRTUAL
//   `IF(record_status = 'A', col, NULL)` column + UNIQUE key, so a soft-deleted row never blocks a new one.
// - Usher station tokens are never stored: only their SHA-256.
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_couple_wedding (
      id                    INT UNSIGNED  NOT NULL AUTO_INCREMENT,
      uuid                  CHAR(36)      NOT NULL,
      user_id               BIGINT        NOT NULL,
      user_active           BIGINT        GENERATED ALWAYS AS (IF(record_status = 'A', user_id, NULL)) VIRTUAL,
      slug                  VARCHAR(40)   NOT NULL,
      slug_active           VARCHAR(40)   GENERATED ALWAYS AS (IF(record_status = 'A', slug, NULL)) VIRTUAL,
      partner_one_name      VARCHAR(100)  NOT NULL,
      partner_two_name      VARCHAR(100)  NOT NULL,
      partner_one_name_zh   VARCHAR(50)   DEFAULT NULL,
      partner_two_name_zh   VARCHAR(50)   DEFAULT NULL,
      event_start_dt        BIGINT        DEFAULT NULL,
      venue_name            VARCHAR(200)  DEFAULT NULL,
      venue_address         VARCHAR(500)  DEFAULT NULL,
      venue_map_url         VARCHAR(500)  DEFAULT NULL,
      banquet_notes         VARCHAR(1000) DEFAULT NULL,
      rsvp_deadline_dt      BIGINT        DEFAULT NULL,
      max_party_size        TINYINT UNSIGNED NOT NULL DEFAULT 4,
      rsvp_settings         VARCHAR(1000) NOT NULL DEFAULT '{}',
      theme                 VARCHAR(32)   NOT NULL DEFAULT 'hongbao',
      theme_accent          VARCHAR(16)   DEFAULT NULL,
      site_content          MEDIUMTEXT    NOT NULL,
      is_published          TINYINT(1)    NOT NULL DEFAULT 0,
      hide_footer_badge     TINYINT(1)    NOT NULL DEFAULT 0,
      seating_version       INT UNSIGNED  NOT NULL DEFAULT 0,
      seating_settings      VARCHAR(2000) NOT NULL DEFAULT '{}',
      angbao_counted        VARCHAR(500)  NOT NULL DEFAULT '{}',
      custom_domain         VARCHAR(253)  DEFAULT NULL,
      custom_domain_active  VARCHAR(253)  GENERATED ALWAYS AS (IF(record_status = 'A', custom_domain, NULL)) VIRTUAL,
      purged_dt             BIGINT        DEFAULT NULL,
      record_status         CHAR(1)       NOT NULL DEFAULT 'A',
      created_dt            BIGINT        NOT NULL,
      updated_dt            BIGINT        DEFAULT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_couple_wedding_uuid (uuid),
      UNIQUE KEY uq_couple_wedding_user_active (user_active),
      UNIQUE KEY uq_couple_wedding_slug_active (slug_active),
      UNIQUE KEY uq_couple_wedding_domain_active (custom_domain_active),
      KEY idx_couple_wedding_slug (slug, record_status),
      CONSTRAINT FK_tb_couple_wedding_user FOREIGN KEY (user_id) REFERENCES tb_aa_auth_user (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_couple_table (
      id            INT UNSIGNED  NOT NULL AUTO_INCREMENT,
      uuid          CHAR(36)      NOT NULL,
      wedding_id    INT UNSIGNED  NOT NULL,
      label         VARCHAR(20)   NOT NULL,
      name          VARCHAR(60)   DEFAULT NULL,
      shape         VARCHAR(8)    NOT NULL DEFAULT 'round',
      capacity      TINYINT UNSIGNED NOT NULL DEFAULT 10,
      pos_x         SMALLINT UNSIGNED NOT NULL,
      pos_y         SMALLINT UNSIGNED NOT NULL,
      rotation      SMALLINT UNSIGNED NOT NULL DEFAULT 0,
      sort_order    SMALLINT UNSIGNED NOT NULL DEFAULT 0,
      record_status CHAR(1)       NOT NULL DEFAULT 'A',
      created_dt    BIGINT        NOT NULL,
      updated_dt    BIGINT        DEFAULT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_couple_table_uuid (uuid),
      KEY idx_couple_table_wedding (wedding_id, record_status, sort_order),
      CONSTRAINT FK_tb_couple_table_wedding FOREIGN KEY (wedding_id) REFERENCES tb_couple_wedding (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_couple_guest (
      id                    INT UNSIGNED  NOT NULL AUTO_INCREMENT,
      uuid                  CHAR(36)      NOT NULL,
      wedding_id            INT UNSIGNED  NOT NULL,
      invite_code           CHAR(8)       NOT NULL,
      name                  VARCHAR(255)  NOT NULL,
      party_names           VARCHAR(1000) NOT NULL DEFAULT '[]',
      email                 VARCHAR(255)  DEFAULT NULL,
      phone                 VARCHAR(20)   DEFAULT NULL,
      phone_active          VARCHAR(20)   GENERATED ALWAYS AS (IF(record_status = 'A', phone, NULL)) VIRTUAL,
      side                  VARCHAR(8)    DEFAULT NULL,
      group_name            VARCHAR(50)   DEFAULT NULL,
      status                VARCHAR(10)   NOT NULL DEFAULT 'pending',
      invited_seats         TINYINT UNSIGNED NOT NULL DEFAULT 1,
      attending_count       TINYINT UNSIGNED DEFAULT NULL,
      baby_chairs           TINYINT UNSIGNED NOT NULL DEFAULT 0,
      dietary_tags          VARCHAR(200)  NOT NULL DEFAULT '[]',
      dietary_notes         VARCHAR(255)  DEFAULT NULL,
      custom_answer         VARCHAR(500)  DEFAULT NULL,
      message               VARCHAR(1000) DEFAULT NULL,
      source                VARCHAR(8)    NOT NULL,
      table_id              INT UNSIGNED  DEFAULT NULL,
      responded_dt          BIGINT        DEFAULT NULL,
      checked_in_dt         BIGINT        DEFAULT NULL,
      checked_in_count      TINYINT UNSIGNED DEFAULT NULL,
      checked_in_by         VARCHAR(60)   DEFAULT NULL,
      angbao_amount_cents   INT UNSIGNED  DEFAULT NULL,
      angbao_method         VARCHAR(8)    DEFAULT NULL,
      angbao_recorded_by    VARCHAR(60)   DEFAULT NULL,
      angbao_recorded_dt    BIGINT        DEFAULT NULL,
      record_status         CHAR(1)       NOT NULL DEFAULT 'A',
      created_dt            BIGINT        NOT NULL,
      updated_dt            BIGINT        DEFAULT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_couple_guest_uuid (uuid),
      UNIQUE KEY uq_couple_guest_invite_code (invite_code),
      UNIQUE KEY uq_couple_guest_phone_active (wedding_id, phone_active),
      KEY idx_couple_guest_wedding (wedding_id, record_status),
      KEY idx_couple_guest_table (table_id),
      CONSTRAINT FK_tb_couple_guest_wedding FOREIGN KEY (wedding_id) REFERENCES tb_couple_wedding (id),
      CONSTRAINT FK_tb_couple_guest_table FOREIGN KEY (table_id) REFERENCES tb_couple_table (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // Append-only, no personal data, no record_status (the purge hard-deletes it with the guests).
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_couple_rsvp_submission (
      id              INT UNSIGNED  NOT NULL AUTO_INCREMENT,
      wedding_id      INT UNSIGNED  NOT NULL,
      guest_id        INT UNSIGNED  NOT NULL,
      attending       TINYINT(1)    NOT NULL,
      attending_count TINYINT UNSIGNED DEFAULT NULL,
      was_update      TINYINT(1)    NOT NULL,
      created_dt      BIGINT        NOT NULL,
      PRIMARY KEY (id),
      KEY idx_couple_rsvp_submission_wedding (wedding_id, created_dt),
      KEY idx_couple_rsvp_submission_guest (guest_id),
      CONSTRAINT FK_tb_couple_rsvp_submission_wedding FOREIGN KEY (wedding_id) REFERENCES tb_couple_wedding (id),
      CONSTRAINT FK_tb_couple_rsvp_submission_guest FOREIGN KEY (guest_id) REFERENCES tb_couple_guest (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_couple_station (
      id                INT UNSIGNED  NOT NULL AUTO_INCREMENT,
      uuid              CHAR(36)      NOT NULL,
      wedding_id        INT UNSIGNED  NOT NULL,
      name              VARCHAR(60)   NOT NULL,
      token_hash        CHAR(64)      NOT NULL,
      token_hint        CHAR(4)       NOT NULL,
      can_record_angbao TINYINT(1)    NOT NULL DEFAULT 1,
      last_used_dt      BIGINT        DEFAULT NULL,
      revoked_dt        BIGINT        DEFAULT NULL,
      record_status     CHAR(1)       NOT NULL DEFAULT 'A',
      created_dt        BIGINT        NOT NULL,
      updated_dt        BIGINT        DEFAULT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_couple_station_uuid (uuid),
      UNIQUE KEY uq_couple_station_token (token_hash),
      KEY idx_couple_station_wedding (wedding_id, record_status),
      CONSTRAINT FK_tb_couple_station_wedding FOREIGN KEY (wedding_id) REFERENCES tb_couple_wedding (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_couple_order (
      id                INT UNSIGNED  NOT NULL AUTO_INCREMENT,
      uuid              CHAR(36)      NOT NULL,
      wedding_id        INT UNSIGNED  NOT NULL,
      user_id           BIGINT        NOT NULL,
      product           VARCHAR(32)   NOT NULL,
      amount_cents      INT UNSIGNED  NOT NULL,
      currency          CHAR(3)       NOT NULL DEFAULT 'SGD',
      status            VARCHAR(10)   NOT NULL DEFAULT 'requested',
      domain            VARCHAR(253)  DEFAULT NULL,
      note              VARCHAR(500)  DEFAULT NULL,
      payment_reference VARCHAR(12)   NOT NULL,
      paid_dt           BIGINT        DEFAULT NULL,
      activated_dt      BIGINT        DEFAULT NULL,
      cancelled_dt      BIGINT        DEFAULT NULL,
      expires_dt        BIGINT        DEFAULT NULL,
      updated_by        VARCHAR(64)   DEFAULT NULL,
      record_status     CHAR(1)       NOT NULL DEFAULT 'A',
      created_dt        BIGINT        NOT NULL,
      updated_dt        BIGINT        DEFAULT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_couple_order_uuid (uuid),
      UNIQUE KEY uq_couple_order_payment_reference (payment_reference),
      KEY idx_couple_order_wedding (wedding_id, record_status, created_dt),
      KEY idx_couple_order_status (status, record_status),
      CONSTRAINT FK_tb_couple_order_wedding FOREIGN KEY (wedding_id) REFERENCES tb_couple_wedding (id),
      CONSTRAINT FK_tb_couple_order_user FOREIGN KEY (user_id) REFERENCES tb_aa_auth_user (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_couple_interest (
      id              INT UNSIGNED  NOT NULL AUTO_INCREMENT,
      email           VARCHAR(255)  NOT NULL,
      product         VARCHAR(32)   NOT NULL,
      source          VARCHAR(32)   DEFAULT NULL,
      wedding_id      INT UNSIGNED  DEFAULT NULL,
      notified_dt     BIGINT        DEFAULT NULL,
      interest_active VARCHAR(300)  GENERATED ALWAYS AS (IF(record_status = 'A', CONCAT(product, ':', email), NULL)) VIRTUAL,
      record_status   CHAR(1)       NOT NULL DEFAULT 'A',
      created_dt      BIGINT        NOT NULL,
      updated_dt      BIGINT        DEFAULT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_couple_interest_active (interest_active),
      KEY idx_couple_interest_product (product, record_status),
      CONSTRAINT FK_tb_couple_interest_wedding FOREIGN KEY (wedding_id) REFERENCES tb_couple_wedding (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

export async function down(knex: Knex): Promise<void> {
  // Reverse FK order.
  for (const table of [
    "tb_couple_interest",
    "tb_couple_order",
    "tb_couple_station",
    "tb_couple_rsvp_submission",
    "tb_couple_guest",
    "tb_couple_table",
    "tb_couple_wedding",
  ]) {
    await knex.schema.dropTableIfExists(table);
  }
}
