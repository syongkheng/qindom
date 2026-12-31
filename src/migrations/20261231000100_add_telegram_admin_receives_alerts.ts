import type { Knex } from "knex";
import { RecordStatus } from "../constants/RecordStatus.js";

// Who gets the crash alerts, contact-form messages and wedding visit notices is now ticked per admin.
// The admins there are today keep receiving them; admins added later don't until ticked.
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`ALTER TABLE tb_telegram_admin ADD COLUMN receives_alerts BOOLEAN NOT NULL DEFAULT FALSE`);
  await knex.raw(`UPDATE tb_telegram_admin SET receives_alerts = TRUE WHERE record_status = ?`, [RecordStatus.ACTIVE]);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`ALTER TABLE tb_telegram_admin DROP COLUMN receives_alerts`);
}
