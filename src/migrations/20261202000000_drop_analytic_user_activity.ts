import type { Knex } from "knex";

// The fndom session heartbeat (POST /analytics/heartbeat, every 30 s) was removed (user decision,
// 2026-12-02): nothing ever read tb_analytic_user_activity, and it held a username, IP and user
// agent per browser session. The table goes with it.
//
// down() only recreates the empty table (schema from 20260626000000_analytics_system_and_event_table,
// never altered since) — the dropped rows aren't recoverable.
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`DROP TABLE IF EXISTS tb_analytic_user_activity`);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS tb_analytic_user_activity (
      session_id   VARCHAR(64)  NOT NULL,
      user_id      VARCHAR(64)  NULL,
      last_seen_at BIGINT       NOT NULL,
      ip_address   VARCHAR(45)  NULL,
      user_agent   TEXT         NULL,
      \`system\`   VARCHAR(64)  NULL,
      PRIMARY KEY (session_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}
