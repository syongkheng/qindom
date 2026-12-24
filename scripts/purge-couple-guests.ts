/**
 * PDPA purge for Twofold (the `couple` module). HAND-RUN ONLY: never wired to a scheduler.
 *
 *   npx tsx scripts/purge-couple-guests.ts --dry-run   # counts only, deletes nothing
 *   npx tsx scripts/purge-couple-guests.ts             # hard-deletes
 *
 * Hard-deletes, for every wedding whose event was more than 183 days ago: its RSVP submissions, guests,
 * stations and tables, plus its `couple-site` analytics events; then stamps `purged_dt`, clears the
 * counted-angbao totals and bumps `seating_version`. Also deletes "notify me" rows 30 days after the
 * owner marked them notified. The wedding row, site content and orders are kept.
 * Which database it hits follows `NODE_ENV` / the env file, like `npm run migrate`. See src/couple/README.md.
 */
import "../src/config/loadEnv.js";
import db from "../src/config/db/mysql.js";
import { AnalyticsSystemService } from "../src/analytics/AnalyticsSystem.service.js";
import { AnalyticsDashboardService } from "../src/analytics/AnalyticsDashboard.service.js";
import { CouplePurgeService } from "../src/couple/CouplePurge.service.js";

const dryRun = process.argv.includes("--dry-run");
const service = new CouplePurgeService(db, new AnalyticsDashboardService(db, new AnalyticsSystemService(db)));

async function main(): Promise<void> {
  console.log(JSON.stringify(await service.run(dryRun), null, 2));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
