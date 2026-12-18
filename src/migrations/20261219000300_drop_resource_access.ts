import type { Knex } from "knex";

// Analytics dashboard sharing was removed (2026-12-19): only the OWNER views dashboards.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("tb_aa_resource_access");
}

/** Not reversible: the grants are gone. */
export async function down(): Promise<void> {}
