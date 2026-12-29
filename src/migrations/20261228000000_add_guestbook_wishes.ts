import type { Knex } from "knex";

// The owner's choice of the messages offered on a guest's phone, as JSON. NULL means the standard ones, so
// existing guestbooks need nothing filled in.
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`ALTER TABLE tb_guestbook_event ADD COLUMN wishes TEXT NULL`);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`ALTER TABLE tb_guestbook_event DROP COLUMN wishes`);
}
