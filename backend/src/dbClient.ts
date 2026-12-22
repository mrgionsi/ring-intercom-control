import sqlite3 from 'sqlite3';
import { open, Database } from 'sqlite';
import pg from 'pg';

import { logger } from './logger.js';

export type DbDialect = 'sqlite' | 'postgres';

export type SqlParam = string | number | null | boolean;

/**
 * Minimal data-access interface shared by the SQLite and Postgres backends.
 *
 * Queries are written once with `?` placeholders and SQLite-compatible SQL that
 * Postgres also understands (ON CONFLICT ... DO UPDATE, LIMIT/OFFSET, COALESCE).
 * The Postgres adapter rewrites placeholders to `$1, $2, ...` and translates the
 * few DDL differences (AUTOINCREMENT -> SERIAL) in `exec`.
 */
export interface SqlClient {
  readonly dialect: DbDialect;
  get<T>(sql: string, ...params: SqlParam[]): Promise<T | undefined>;
  all<T>(sql: string, ...params: SqlParam[]): Promise<T[]>;
  run(sql: string, ...params: SqlParam[]): Promise<void>;
  /** Run one or more statements without parameters (schema changes). */
  exec(sql: string): Promise<void>;
  /** Run `fn` in a transaction; the callback must use the client it receives. */
  transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T>;
  tableExists(table: string): Promise<boolean>;
  columnNames(table: string): Promise<string[]>;
  close(): Promise<void>;
}

export type DbOptions =
  | { client: 'sqlite'; filename: string; readonly?: boolean }
  | { client: 'postgres'; connectionString?: string };

/** Rewrite `?` placeholders to `$n`, leaving quoted strings/identifiers alone. */
export function toPgPlaceholders(sql: string): string {
  let out = '';
  let index = 0;
  let quote: string | null = null;
  for (const ch of sql) {
    if (quote) {
      if (ch === quote) quote = null;
      out += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === '?') {
      index += 1;
      out += `$${index}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/** Translate the SQLite DDL used by this app to Postgres. */
export function toPgDdl(sql: string): string {
  return sql.replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, 'SERIAL PRIMARY KEY');
}

class SqliteClient implements SqlClient {
  readonly dialect = 'sqlite' as const;

  constructor(private readonly db: Database<sqlite3.Database, sqlite3.Statement>) {}

  async get<T>(sql: string, ...params: SqlParam[]): Promise<T | undefined> {
    return await this.db.get<T>(sql, ...params);
  }

  async all<T>(sql: string, ...params: SqlParam[]): Promise<T[]> {
    return await this.db.all<T[]>(sql, ...params);
  }

  async run(sql: string, ...params: SqlParam[]): Promise<void> {
    await this.db.run(sql, ...params);
  }

  async exec(sql: string): Promise<void> {
    await this.db.exec(sql);
  }

  async transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    // A single SQLite connection is shared, so the transaction runs on it directly.
    await this.db.exec('BEGIN');
    try {
      const result = await fn(this);
      await this.db.exec('COMMIT');
      return result;
    } catch (error) {
      await this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async tableExists(table: string): Promise<boolean> {
    const row = await this.db.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name = ?",
      table
    );
    return Boolean(row);
  }

  async columnNames(table: string): Promise<string[]> {
    // PRAGMA does not accept bound parameters; table names are internal constants.
    const rows = await this.db.all<Array<{ name: string }>>(
      `PRAGMA table_info(${table})`
    );
    return rows.map((r) => r.name);
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}

type PgQueryable = pg.Pool | pg.PoolClient;

// COUNT(*) and other BIGINT results come back as strings by default; the app's
// values (row counts, ids) fit safely in a JS number.
const PG_INT8_OID = 20;
const pgTypes = {
  getTypeParser(oid: number, format?: string) {
    if (oid === PG_INT8_OID && format !== 'binary') {
      return (value: string) => Number.parseInt(value, 10);
    }
    return pg.types.getTypeParser(oid, format as 'text');
  }
} as pg.CustomTypesConfig;

class PostgresClient implements SqlClient {
  readonly dialect = 'postgres' as const;

  constructor(
    private readonly conn: PgQueryable,
    private readonly pool: pg.Pool
  ) {}

  async get<T>(sql: string, ...params: SqlParam[]): Promise<T | undefined> {
    const result = await this.conn.query(toPgPlaceholders(sql), params);
    return result.rows[0] as T | undefined;
  }

  async all<T>(sql: string, ...params: SqlParam[]): Promise<T[]> {
    const result = await this.conn.query(toPgPlaceholders(sql), params);
    return result.rows as T[];
  }

  async run(sql: string, ...params: SqlParam[]): Promise<void> {
    await this.conn.query(toPgPlaceholders(sql), params);
  }

  async exec(sql: string): Promise<void> {
    // Without parameters pg uses the simple query protocol, which accepts
    // several statements in one string.
    await this.conn.query(toPgDdl(sql));
  }

  async transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(new PostgresClient(client, this.pool));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async tableExists(table: string): Promise<boolean> {
    const result = await this.conn.query(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema = current_schema() AND table_name = $1`,
      [table]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async columnNames(table: string): Promise<string[]> {
    const result = await this.conn.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = $1`,
      [table]
    );
    return result.rows.map((r) => r.column_name);
  }

  getPool(): pg.Pool {
    return this.pool;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export async function openSqlClient(options: DbOptions): Promise<SqlClient> {
  if (options.client === 'postgres') {
    // With no connection string, pg falls back to the standard PG* env vars.
    const pool = new pg.Pool({
      connectionString: options.connectionString || undefined,
      types: pgTypes
    });
    // Emitted when an idle connection breaks, for example when Postgres
    // restarts. The pool replaces it; without a listener the process would exit.
    pool.on('error', (error) => {
      logger.warn(`Lost an idle Postgres connection: ${error.message}`);
    });
    // Fail fast on bad credentials/host instead of at the first request.
    try {
      const probe = await pool.connect();
      probe.release();
    } catch (error) {
      await pool.end().catch(() => {});
      throw error;
    }
    return new PostgresClient(pool, pool);
  }

  const db = await open({
    filename: options.filename,
    driver: sqlite3.Database,
    // Read-only also means a missing file is an error instead of a new empty DB.
    ...(options.readonly ? { mode: sqlite3.OPEN_READONLY } : {})
  });
  await db.exec('PRAGMA foreign_keys = ON');
  return new SqliteClient(db);
}

/** The Postgres pool behind a client, for sharing with the session store. */
export function getPgPool(client: SqlClient): pg.Pool | null {
  return client instanceof PostgresClient ? client.getPool() : null;
}
