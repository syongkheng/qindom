import { Knex } from "knex";
import { trace } from "./logging/Trace.js";
import { logger } from "./logging/Logger.js";
import { sanitizeText } from "./logging/LogSanitizer.js";
import { BaseException } from "../exceptions/AppExceptions.js";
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
 * `cause` so the request tree's exception event still shows what the driver said.
 */
function wrapDbError(method: string, operation: string, error: unknown): Error {
  const description = describeDbError(error);
  logger.error(`${LOG_LABEL}.${method}`, `${operation} error: ${description}`);
  return Object.assign(new Error(`${operation} failed: ${description}`), { cause: error });
}

/**
 * The only way services talk to MySQL. Each statement adds a timed line (`tb_x.find() - 3ms`, table
 * and operation only, never values) to the active trace step (`trace.sql`); outside a request
 * nothing is logged. Driver errors become plain `Error`s (500); module SQL lives in the owning
 * service, never here.
 */
class KnexSqlUtilities {
  constructor(private knex: Knex) {}

  // CREATE
  async insert<T = any, R = T>(table: string, data: Partial<T>): Promise<R> {
    try {
      const t0 = Date.now();
      const [id] = await this.knex(table).insert(data);
      const [row] = await this.knex(table).where({ id }).select("*");
      trace.sql(`${table}.insert()`, Date.now() - t0);
      return row as R;
    } catch (error) {
      throw wrapDbError("insert", "Insert", error);
    }
  }

  /** INSERT one row without re-reading it: returns the new auto-increment id. */
  async insertId<T = any>(table: string, data: Partial<T>): Promise<number> {
    try {
      const t0 = Date.now();
      const [id] = await this.knex(table).insert(data);
      trace.sql(`${table}.insertId()`, Date.now() - t0);
      return Number(id);
    } catch (error) {
      throw wrapDbError("insertId", "Insert", error);
    }
  }

  /** One multi-row INSERT (no re-read). An empty list sends no statement. Returns the number of rows sent. */
  async insertMany<T = any>(table: string, rows: Partial<T>[]): Promise<number> {
    if (!rows.length) return 0;
    try {
      const t0 = Date.now();
      await this.knex(table).insert(rows);
      trace.sql(`${table}.insertMany(${rows.length})`, Date.now() - t0);
      return rows.length;
    } catch (error) {
      throw wrapDbError("insertMany", "Insert", error);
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
      const t0 = Date.now();
      const result = await query;
      trace.sql(`${table}.findOne()`, Date.now() - t0);
      return result as T | undefined;
    } catch (error) {
      throw wrapDbError("findOne", "Find one", error);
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

      const t0 = Date.now();
      const result = await query;
      trace.sql(`${table}.find()`, Date.now() - t0);

      return result as T[];
    } catch (error) {
      throw wrapDbError("find", "Find", error);
    }
  }

  // UPDATE (returns the matching rows re-read after the update)
  async update<T = any, R = T>(table: string, whereClause: Partial<T>, data: Partial<T>): Promise<R[]> {
    try {
      const t0 = Date.now();
      await this.knex(table).where(whereClause).update(data);
      const rows = await this.knex(table).where(whereClause).select("*");
      trace.sql(`${table}.update()`, Date.now() - t0);
      return rows as R[];
    } catch (error) {
      throw wrapDbError("update", "Update", error);
    }
  }

  /** UPDATE without re-reading the rows: returns how many rows the DB reports as affected. */
  async updateCount<T = any>(table: string, whereClause: Partial<T>, data: Partial<T>): Promise<number> {
    try {
      const t0 = Date.now();
      const affected = await this.knex(table).where(whereClause).update(data);
      trace.sql(`${table}.updateCount()`, Date.now() - t0);
      return affected;
    } catch (error) {
      throw wrapDbError("updateCount", "Update", error);
    }
  }

  /**
   * `UPDATE table SET … WHERE whereClause AND column IN (values)` without re-reading; returns the
   * affected row count. An empty `values` list sends no statement and returns 0.
   */
  async updateCountIn<T = any>(
    table: string,
    whereClause: Partial<T>,
    column: string,
    values: readonly (string | number)[],
    data: Partial<T>,
  ): Promise<number> {
    if (!values.length) return 0;
    try {
      const t0 = Date.now();
      const affected = await this.knex(table).where(whereClause).whereIn(column, values).update(data);
      trace.sql(`${table}.updateCountIn(${column} ×${values.length})`, Date.now() - t0);
      return affected;
    } catch (error) {
      throw wrapDbError("updateCountIn", "Update", error);
    }
  }

  // DELETE
  async delete<T = any>(table: string, whereClause: Partial<T>): Promise<number> {
    try {
      const t0 = Date.now();
      const result = await this.knex(table).where(whereClause).delete();
      trace.sql(`${table}.delete()`, Date.now() - t0);
      return result;
    } catch (error) {
      throw wrapDbError("delete", "Delete", error);
    }
  }

  // RAW (always use bindings)
  async raw<T = any>(sql: string, bindings: readonly unknown[] = []): Promise<T> {
    try {
      const query = this.knex.raw(sql, bindings as readonly Knex.RawBinding[]);
      const t0 = Date.now();
      const [rows] = await query;
      trace.sql("raw()", Date.now() - t0);
      return rows as T;
    } catch (error) {
      throw wrapDbError("raw", "Raw query", error);
    }
  }

  // COUNT
  async count<T = any>(table: string, whereClause: Partial<T> = {}): Promise<number> {
    try {
      const query = this.knex(table).where(whereClause).count<{ count: number }[]>({ count: "*" });
      const t0 = Date.now();
      const result = await query;
      trace.sql(`${table}.count()`, Date.now() - t0);
      return Number(result[0]?.count || 0);
    } catch (error) {
      throw wrapDbError("count", "Count", error);
    }
  }

  /**
   * Runs `callback` in one transaction (commit on success, rollback on any throw).
   *
   * The callback gets the raw knex `trx` and `tx`, a `KnexSqlUtilities` bound to the same
   * transaction: prefer `tx.insert/insertId/insertMany/update/updateCount/updateCountIn/find/...(…)`
   * so each statement is timed in the request tree. A typed exception (`BaseException`) thrown inside is
   * rethrown unchanged (keeps its 4xx); anything else becomes a plain `Error` (500) with the cause kept.
   */
  async transaction<T>(callback: (trx: Knex.Transaction, tx: KnexSqlUtilities) => Promise<T>): Promise<T> {
    const t0 = Date.now();
    try {
      const result = await this.knex.transaction((trx) => callback(trx, new KnexSqlUtilities(trx)));
      trace.sql("transaction() committed", Date.now() - t0);
      return result;
    } catch (error) {
      trace.sql("transaction() rolled back", Date.now() - t0);
      if (error instanceof BaseException) throw error;
      throw wrapDbError("transaction", "Transaction", error);
    }
  }

  async upsert<T = any>(table: string, data: Partial<T>, conflictKey: string, updateData?: Partial<T>): Promise<void> {
    try {
      const query = this.knex(table)
        .insert(data)
        .onConflict(conflictKey)
        .merge(updateData ?? data);
      const t0 = Date.now();
      await query;
      trace.sql(`${table}.upsert()`, Date.now() - t0);
    } catch (error) {
      throw wrapDbError("upsert", "Upsert", error);
    }
  }
}

export default KnexSqlUtilities;
