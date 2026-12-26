import type { Knex } from "knex";

// Records when each person agreed to the privacy policy, and to which version of it. Nullable and not
// backfilled: rows from before this have no consent on record, and accounts are asked once at sign-in.
export async function up(knex: Knex): Promise<void> {
  for (const table of ["tb_aa_auth_user", "tb_guestbook_guest"]) {
    await knex.raw(
      `ALTER TABLE ${table} ADD COLUMN consent_dt BIGINT NULL, ADD COLUMN consent_version VARCHAR(10) NULL`,
    );
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const table of ["tb_aa_auth_user", "tb_guestbook_guest"]) {
    await knex.raw(`ALTER TABLE ${table} DROP COLUMN consent_dt, DROP COLUMN consent_version`);
  }
}
