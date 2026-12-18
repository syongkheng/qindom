import type { Knex } from "knex";

/** The To-do module (and its lock-screen widget feed) was removed. The dropped tasks aren't recoverable. */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`DROP TABLE IF EXISTS tb_todo_task`);
  await knex.raw(`DELETE FROM tb_telegram_log_subscription WHERE module_key = 'todo'`);
}

/** Recreates the empty table only. */
export async function down(knex: Knex): Promise<void> {
  const original = await import("./20261103000000_create_todo_task.js");
  await original.up(knex);
}
