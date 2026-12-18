import type { Knex } from "knex";

/**
 * The itinerary planner and the two modules only it used (trip suggestions, geocode) were removed.
 * The dropped rows aren't recoverable from git; restoring the feature also needs the tables recreated
 * (see the earlier migrations that built them).
 */
export async function up(knex: Knex): Promise<void> {
  for (const table of [
    "tb_travel_agenda_item",
    "tb_travel_itinerary_booking",
    "tb_travel_itinerary_view",
    "tb_travel_note_item",
    "tb_travel_packing_item",
    "tb_travel_itinerary",
    "tb_suggestion_note",
    "tb_suggestion_packing",
    "tb_geocode_cache",
  ]) {
    await knex.raw(`DROP TABLE IF EXISTS ${table}`);
  }
  await knex.raw(`DELETE FROM tb_telegram_log_subscription WHERE module_key IN ('itinerary', 'suggestion', 'geocode')`);
}

/** Nothing to undo: the tables are gone on purpose. */
export async function down(): Promise<void> {}
