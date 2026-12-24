import type { Knex } from "knex";

// One analytics system covers every Twofold couple site (events carry `properties.weddingId`).
// `allowed_origins` stays empty: couple sites live on many hosts (subdomains, custom domains), so the
// lenient ingest endpoint takes any Origin. INSERT IGNORE: re-running (or a hand-made row) is harmless.
const SYSTEM_KEY = "couple-site";
const BREAKPOINTS = [
  { key: "sm", label: "Small (≤460px)", maxWidth: 460, size: "small" },
  { key: "md", label: "Medium (≤820px)", maxWidth: 820, size: "medium" },
  { key: "lg", label: "Large (≤1024px)", maxWidth: 1024, size: "large" },
  { key: "xl", label: "X-Large (>1024px)", maxWidth: null, size: "large" },
];

export async function up(knex: Knex): Promise<void> {
  const now = Date.now();
  await knex.raw(
    `INSERT IGNORE INTO tb_analytics_system
       (system_key, display_name, breakpoints, allowed_origins, record_status, created_dt, updated_dt)
     VALUES (?, ?, ?, '[]', 'A', ?, ?)`,
    [SYSTEM_KEY, "Twofold sites", JSON.stringify(BREAKPOINTS), now, now],
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw("DELETE FROM tb_analytics_system WHERE system_key = ?", [SYSTEM_KEY]);
}
