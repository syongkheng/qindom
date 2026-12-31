import { Knex } from "knex";
import { logger } from "./logging/Logger.js";
import { sanitizeText } from "./logging/LogSanitizer.js";
import { toMessage } from "./ErrorUtilities.js";

const LOG_LABEL = "KnexSqlUtilities";

export interface FindOptions {
  limit?: number;
  offset?: number;
  orderBy?: string;
  orderDirection?: "asc" | "desc";
  columns?: readonly string[];
  extraWhere?: (queryBuilder: Knex.QueryBuilder) => void;
}

/**
 * "ER_DUP_ENTRY: Duplicate entry '[Redacted]' for key …": the driver's code + message, never the SQL
 * or its bound values (knex runs with `compileSqlOnError: false`, and the message is sanitised).
 */
export function describeDbError(error: unknown): string {
  const e = error as { code?: unknown; sqlMessage?: unknown } | null;
  if (typeof e?.sqlMessage === "string") {
    return `${typeof e.code === "string" ? e.code : "DB_ERROR"}: ${sanitizeText(e.sqlMessage)}`;
  }
  return sanitizeText(toMessage(error));
}

/**
 * Wraps a driver error in a plain `Error` (→ generic 500 via `route()`), keeping the original as
 * `cause` so the error log still shows what the driver said.
 */
function wrapDbError(method: string, operation: string, error: unknown): Error {
  const description = describeDbError(error);
  logger.error(`${LOG_LABEL}.${method}`, `${operation} error: ${description}`);
  return Object.assign(new Error(`${operation} failed: ${description}`), { cause: error });
}

/** The only way services talk to MySQL. Driver errors become plain `Error`s (500); module SQL lives in the owning service. */
class KnexSqlUtilities {
  constructor(private knex: Knex) {}

  /**
   * Runs `work` in one transaction: committed when it resolves, rolled back when it throws (the error is
   * passed on unchanged). Only statements made through `tx` are part of it.
   */
  async transaction<T>(work: (tx: KnexSqlUtilities) => Promise<T>): Promise<T> {
    return this.knex.transaction((trx) => work(new KnexSqlUtilities(trx)));
  }

  // CREATE
  async insert<T = any, R = T>(table: string, data: Partial<T>): Promise<R> {
    try {
      const [id] = await this.knex(table).insert(data);
      const [row] = await this.knex(table).where({ id }).select("*");
      return row as R;
    } catch (error) {
      throw wrapDbError("insert", "Insert", error);
    }
  }

  // READ - Single record
  async findOne<T = any>(
    table: string,
    whereClause: Partial<T> = {},
    columns: readonly string[] = ["*"],
  ): Promise<T | undefined> {
    try {
      const query = this.knex(table).select(columns).where(whereClause).first();
      const result = await query;
      return result as T | undefined;
    } catch (error) {
      throw wrapDbError("findOne", "Find one", error);
    }
  }

  // READ - one record, locked until the transaction ends (call it on a `transaction`'s `tx`)
  async findOneForUpdate<T = any>(
    table: string,
    whereClause: Partial<T>,
    columns: readonly string[],
  ): Promise<T | undefined> {
    try {
      const result = await this.knex(table).select(columns).where(whereClause).forUpdate().first();
      return result as T | undefined;
    } catch (error) {
      throw wrapDbError("findOneForUpdate", "Find one for update", error);
    }
  }

  // READ - Multiple records
  async find<T = any>(table: string, whereClause: Partial<T> = {}, options: FindOptions = {}): Promise<T[]> {
    try {
      let query = this.knex(table).where(whereClause);

      if (options.extraWhere) options.extraWhere(query);
      if (options.limit) query = query.limit(options.limit);
      if (options.offset) query = query.offset(options.offset);
      if (options.orderBy) query = query.orderBy(options.orderBy, options.orderDirection || "asc");
      query = options.columns ? query.select(options.columns) : query.select("*");
      const result = await query;

      return result as T[];
    } catch (error) {
      throw wrapDbError("find", "Find", error);
    }
  }

  // UPDATE (returns the matching rows re-read after the update)
  async update<T = any, R = T>(table: string, whereClause: Partial<T>, data: Partial<T>): Promise<R[]> {
    try {
      await this.knex(table).where(whereClause).update(data);
      const rows = await this.knex(table).where(whereClause).select("*");
      return rows as R[];
    } catch (error) {
      throw wrapDbError("update", "Update", error);
    }
  }

  /**
   * UPDATE for many rows: nothing is re-read, and the number matched is returned. Refuses to run with
   * neither a `whereClause` column nor `extraWhere`, which would write the whole table.
   */
  async updateMany<T = any>(
    table: string,
    whereClause: Partial<T>,
    data: Partial<T>,
    extraWhere?: FindOptions["extraWhere"],
  ): Promise<number> {
    if (Object.keys(whereClause).length === 0 && !extraWhere) throw new Error(`Unfiltered update of ${table}`);
    try {
      const query = this.knex(table).where(whereClause);
      if (extraWhere) extraWhere(query);
      return await query.update(data);
    } catch (error) {
      throw wrapDbError("updateMany", "Update many", error);
    }
  }

  // DELETE
  async delete<T = any>(table: string, whereClause: Partial<T>): Promise<number> {
    try {
      const result = await this.knex(table).where(whereClause).delete();
      return result;
    } catch (error) {
      throw wrapDbError("delete", "Delete", error);
    }
  }

  // RAW (always use bindings)
  async raw<T = any>(sql: string, bindings: readonly unknown[] = []): Promise<T> {
    try {
      const query = this.knex.raw(sql, bindings as readonly Knex.RawBinding[]);
      const [rows] = await query;
      return rows as T;
    } catch (error) {
      throw wrapDbError("raw", "Raw query", error);
    }
  }
  // COUNT
  async count<T = any>(table: string, whereClause: Partial<T> = {}): Promise<number> {
    try {
      const query = this.knex(table).where(whereClause).count<{ count: number }[]>({ count: "*" });
      const result = await query;
      return Number(result[0]?.count || 0);
    } catch (error) {
      throw wrapDbError("count", "Count", error);
    }
  }
}

export default KnexSqlUtilities;
