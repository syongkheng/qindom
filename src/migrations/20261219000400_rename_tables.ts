import type { Knex } from "knex";

// Table names standardised to tb_<module>_<thing> (2026-12-19). `aa` keeps the auth tables first.
const RENAMES: [from: string, to: string][] = [
  ["tb_aa_user", "tb_aa_auth_user"],
  ["tb_ss_api_key", "tb_siri_api_key"],
  ["tb_tg_stats_whitelist", "tb_telegram_admin"],
  ["tb_budget_table", "tb_budget"],
  ["tb_analytic_event", "tb_analytics_event"],
  ["tb_analytic_system", "tb_analytics_system"],
  ["tb_lta_busstop", "tb_lta_bus_stop"],
  ["tb_lta_bus_info", "tb_lta_bus_route"],
  ["tb_lrt_mrt_station", "tb_lta_mrt_station"],
];

/** One RENAME TABLE statement, so it is all or nothing. Data, indexes and foreign keys move with it. */
async function rename(knex: Knex, pairs: [string, string][]): Promise<void> {
  await knex.raw(`RENAME TABLE ${pairs.map(([from, to]) => `${from} TO ${to}`).join(", ")}`);
}

export async function up(knex: Knex): Promise<void> {
  await rename(knex, RENAMES);
}

export async function down(knex: Knex): Promise<void> {
  await rename(
    knex,
    RENAMES.map(([from, to]) => [to, from]),
  );
}
