import type { Knex } from "knex";

// The budget module was removed (2026-12-19). Children first, for the foreign keys.
export async function up(knex: Knex): Promise<void> {
  for (const table of ["tb_budget_collaborator", "tb_budget_item", "tb_budget"]) {
    await knex.schema.dropTableIfExists(table);
  }
  await knex.raw(`DELETE FROM tb_telegram_log_subscription WHERE module_key = 'budget'`);
}

/** Not reversible: the data is gone. */
export async function down(): Promise<void> {}
