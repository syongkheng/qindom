import type { Knex } from "knex";
import { RecordStatus } from "../constants/RecordStatus.js";
import { generateExternalId } from "../utils/ExternalIdUtilities.js";

// Accounts and RSVPs get an 8-character external id: what clients and logs see instead of the
// auto-increment id. `ascii_bin`, so two ids differing only in case are two ids.
//
// The columns stay NULLable: deploy.sh migrates while the old process still serves, and its inserts
// don't name them (NOT NULL is a later release). Every step can be run again after a failure, as MySQL
// DDL doesn't roll back.
//
// `tb_analytics_event.user_id` held the username. It becomes the external id of the account it names,
// else NULL: IRREVERSIBLE (`down()` removes the columns only). It aborts before changing anything if there
// are usernames and not one would be converted.

/** No transaction around the whole file: DDL would commit it. The analytics rewrite takes its own. */
export const config = { transaction: false };

const TABLES = [
  { table: "tb_aa_auth_user", uniqueKey: "uq_aa_auth_user_external_id" },
  { table: "tb_wedding_rsvp", uniqueKey: "uq_wedding_rsvp_external_id" },
] as const;
/** The only system whose people sign in (and so whose usernames reached analytics). */
const AUTH_SYSTEM = "fnd";
const STORED_USER_IDS =
  "SELECT id, user_id, created_at FROM tb_analytics_event WHERE user_id IS NOT NULL AND user_id <> ''";
const KNOWN_EXTERNAL_IDS = "SELECT external_id FROM tb_aa_auth_user WHERE external_id IS NOT NULL";
const UPDATE_CHUNK = 1000;

export interface AnalyticsEventUser {
  id: number;
  user_id: string;
  created_at: number | string;
}

export interface AnalyticsAccount {
  username: string;
  external_id: string;
  created_dt: number | string;
}

export interface AnalyticsUserIdPlan {
  /** External id → the events that are that account's. */
  convert: Map<string, number[]>;
  /** Events whose `user_id` can't be tied to an account for certain. */
  erase: number[];
}

/**
 * What happens to each stored `user_id`. An external id stays. A username of an active account becomes its
 * external id, unless the event is older than the account (the name was someone else's then). Anything
 * else is erased. Compared exactly. Times are Unix ms on both sides.
 *
 * Throws when there are usernames and not one would be converted, whatever the reason: the data can't be
 * what this assumes, and erasing can't be undone.
 */
export function planAnalyticsUserIds(
  events: AnalyticsEventUser[],
  accounts: AnalyticsAccount[],
  externalIds: ReadonlySet<string>,
): AnalyticsUserIdPlan {
  const byUsername = new Map(accounts.map((account) => [account.username, account]));
  const convert = new Map<string, number[]>();
  const erase: number[] = [];
  let usernames = 0;
  let named = 0;

  for (const event of events) {
    if (externalIds.has(event.user_id)) continue;
    usernames++;
    const account = byUsername.get(event.user_id);
    if (account) named++;
    if (!account || Number(event.created_at) < Number(account.created_dt)) {
      erase.push(event.id);
      continue;
    }
    const ids = convert.get(account.external_id);
    if (ids) ids.push(event.id);
    else convert.set(account.external_id, [event.id]);
  }

  if (usernames > 0 && convert.size === 0) {
    throw new Error(
      `Analytics user ids: ${usernames} events hold a username and none can be converted ` +
        `(${named} name an active account, but are older than it). Nothing was erased. Check that ` +
        `tb_aa_auth_user has active rows with system '${AUTH_SYSTEM}', that tb_analytics_event.user_id holds ` +
        "their usernames (exact case), and that created_at and created_dt are both Unix ms. If they really " +
        "should all be erased, set those user_id values to NULL yourself, then migrate again.",
    );
  }
  return { convert, erase };
}

async function selectRows<T>(knex: Knex, sql: string, bindings: string[] = []): Promise<T[]> {
  const [rows] = await knex.raw(sql, bindings);
  return rows as T[];
}

async function setUserId(knex: Knex, value: string | null, ids: number[]): Promise<void> {
  for (let from = 0; from < ids.length; from += UPDATE_CHUNK) {
    const chunk = ids.slice(from, from + UPDATE_CHUNK);
    const marks = chunk.map(() => "?").join(", ");
    await knex.raw(`UPDATE tb_analytics_event SET user_id = ? WHERE id IN (${marks})`, [value, ...chunk]);
  }
}

function activeAccounts<T>(knex: Knex, columns: string): Promise<T[]> {
  return selectRows<T>(knex, `SELECT ${columns} FROM tb_aa_auth_user WHERE \`system\` = ? AND record_status = ?`, [
    AUTH_SYSTEM,
    RecordStatus.ACTIVE,
  ]);
}

async function knownExternalIds(knex: Knex): Promise<Set<string>> {
  const rows = await selectRows<{ external_id: string }>(knex, KNOWN_EXTERNAL_IDS);
  return new Set(rows.map((row) => row.external_id));
}

/**
 * The plan's guard, run before anything is changed. The column may not exist yet, so the username stands in
 * for each account's external id: only whether anything converts matters here.
 */
async function assertAnalyticsUserIdsConvertible(knex: Knex): Promise<void> {
  const hasExternalIds = await knex.schema.hasColumn("tb_aa_auth_user", "external_id");
  const events = await selectRows<AnalyticsEventUser>(knex, STORED_USER_IDS);
  const accounts = await activeAccounts<Omit<AnalyticsAccount, "external_id">>(knex, "username, created_dt");
  planAnalyticsUserIds(
    events,
    accounts.map((account) => ({ ...account, external_id: account.username })),
    hasExternalIds ? await knownExternalIds(knex) : new Set(),
  );
}

/** Run inside one transaction: a run that stops part-way must leave every username in place for the next. */
async function convertAnalyticsUserIds(knex: Knex): Promise<{ converted: number; erased: number }> {
  const events = await selectRows<AnalyticsEventUser>(knex, STORED_USER_IDS);
  const accounts = await activeAccounts<AnalyticsAccount>(knex, "username, external_id, created_dt");

  const { convert, erase } = planAnalyticsUserIds(events, accounts, await knownExternalIds(knex));
  let converted = 0;
  for (const [externalId, ids] of convert) {
    await setUserId(knex, externalId, ids);
    converted += ids.length;
  }
  await setUserId(knex, null, erase);
  return { converted, erased: erase.length };
}

export async function up(knex: Knex): Promise<void> {
  await assertAnalyticsUserIdsConvertible(knex);

  for (const { table } of TABLES) {
    if (await knex.schema.hasColumn(table, "external_id")) continue;
    await knex.raw(`ALTER TABLE ${table} ADD COLUMN external_id CHAR(8) CHARACTER SET ascii COLLATE ascii_bin NULL`);
  }

  // every row, soft-deleted ones included
  for (const { table } of TABLES) {
    const rows = await selectRows<{ id: number }>(knex, `SELECT id FROM ${table} WHERE external_id IS NULL`);
    for (const { id } of rows) {
      await knex.raw(`UPDATE ${table} SET external_id = ? WHERE id = ? AND external_id IS NULL`, [
        generateExternalId(),
        id,
      ]);
    }
  }

  for (const { table, uniqueKey } of TABLES) {
    const existing = await selectRows(knex, `SHOW INDEX FROM ${table} WHERE Key_name = ?`, [uniqueKey]);
    if (existing.length > 0) continue;
    await knex.raw(`ALTER TABLE ${table} ADD UNIQUE KEY ${uniqueKey} (external_id)`);
  }

  const { converted, erased } = await knex.transaction(convertAnalyticsUserIds);
  console.log(`Analytics user ids: ${converted} converted to external ids, ${erased} erased`);
}

// Rolling back then migrating again cannot restore attribution: new ids, and analytics' old ones match nobody.
export async function down(knex: Knex): Promise<void> {
  for (const { table, uniqueKey } of TABLES) {
    await knex.raw(`ALTER TABLE ${table} DROP KEY ${uniqueKey}, DROP COLUMN external_id`);
  }
}
