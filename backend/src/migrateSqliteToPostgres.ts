import { existsSync } from 'fs';

import { closeDb, getDb, initDb } from './db.js';
import { openSqlClient, type SqlClient, type SqlParam } from './dbClient.js';

/**
 * App tables in foreign-key order (parents first). Sessions are not copied:
 * users simply log in again after the switch.
 */
export const MIGRATED_TABLES = [
  'settings',
  'users',
  'user_tokens',
  'ring_accounts',
  'guest_links',
  'unlock_events',
  'login_attempts',
  'login_audit',
  'guest_link_templates',
  'device_health_history',
  'push_subscriptions'
] as const;

/** Tables with an auto-increment `id` whose Postgres sequence must be moved past the copied ids. */
const SERIAL_TABLES = [
  'users',
  'ring_accounts',
  'guest_links',
  'unlock_events',
  'login_audit',
  'guest_link_templates',
  'device_health_history',
  'push_subscriptions'
];

// Postgres allows at most 65535 bind parameters per statement, SQLite 32766.
const MAX_PARAMS_PER_INSERT = 30000;

export type MigrationOptions = {
  /** Path of the SQLite database to copy from. It is opened read-only. */
  sqliteFile: string;
  /** Postgres connection string; when empty, the standard PG* env vars are used. */
  postgresUrl?: string;
  /** Delete rows already in the Postgres tables instead of refusing to run. */
  replace?: boolean;
  onProgress?: (message: string) => void;
};

export type MigrationResult = Record<(typeof MIGRATED_TABLES)[number], number>;

/**
 * Copy all app data from a SQLite file into Postgres, keeping row ids.
 * The Postgres schema is created first if needed. Everything is copied in one
 * transaction, so a failure leaves the Postgres database unchanged.
 */
export async function migrateSqliteToPostgres(
  options: MigrationOptions
): Promise<MigrationResult> {
  const log = options.onProgress ?? (() => {});
  if (!existsSync(options.sqliteFile)) {
    throw new Error(`SQLite database not found: ${options.sqliteFile}`);
  }

  const source = await openSqlClient({
    client: 'sqlite',
    filename: options.sqliteFile,
    readonly: true
  });
  try {
    await initDb({ client: 'postgres', connectionString: options.postgresUrl });
    const target = getDb();

    const missing: string[] = [];
    for (const table of MIGRATED_TABLES) {
      if (!(await source.tableExists(table))) missing.push(table);
    }
    if (missing.includes('users')) {
      throw new Error(
        `${options.sqliteFile} does not look like a Ring Intercom Control database (no users table)`
      );
    }

    const existing = await countRows(target, MIGRATED_TABLES);
    const nonEmpty = Object.entries(existing).filter(([, n]) => n > 0);
    if (nonEmpty.length > 0 && !options.replace) {
      throw new Error(
        'The Postgres database already has data (' +
          nonEmpty.map(([t, n]) => `${t}: ${n}`).join(', ') +
          '). Use an empty database, or pass --replace to delete it first.'
      );
    }

    const result = {} as MigrationResult;
    await target.transaction(async (tx) => {
      if (nonEmpty.length > 0) {
        log('Deleting existing Postgres data (--replace)');
        await tx.exec(`TRUNCATE ${[...MIGRATED_TABLES].reverse().join(', ')} RESTART IDENTITY`);
      }

      for (const table of MIGRATED_TABLES) {
        if (missing.includes(table)) {
          result[table] = 0;
          continue;
        }
        result[table] = await copyTable(source, tx, table);
        log(`${table}: ${result[table]} rows`);
      }

      await resetSequences(tx);

      const copied = await countRows(tx, MIGRATED_TABLES);
      for (const table of MIGRATED_TABLES) {
        if (copied[table] !== result[table]) {
          throw new Error(
            `Row count mismatch for ${table}: copied ${result[table]}, found ${copied[table]}`
          );
        }
      }
    });
    return result;
  } finally {
    await source.close();
    await closeDb();
  }
}

async function countRows(
  client: SqlClient,
  tables: readonly (typeof MIGRATED_TABLES)[number][]
): Promise<MigrationResult> {
  const counts = {} as MigrationResult;
  for (const table of tables) {
    const row = await client.get<{ count: number }>(`SELECT COUNT(1) AS count FROM ${table}`);
    counts[table] = Number(row?.count ?? 0);
  }
  return counts;
}

async function copyTable(source: SqlClient, target: SqlClient, table: string): Promise<number> {
  const targetColumns = new Set(await target.columnNames(table));
  // Copy the columns both sides have; anything only in Postgres keeps its default.
  const columns = (await source.columnNames(table)).filter((c) => targetColumns.has(c));
  const rows = await source.all<Record<string, SqlParam>>(
    `SELECT ${columns.join(', ')} FROM ${table}`
  );
  await insertRows(target, table, columns, rows);
  return rows.length;
}

/** After inserting rows with their ids, make new rows continue after them. */
export async function resetSequences(client: SqlClient): Promise<void> {
  // SQLite keeps track of explicitly inserted ids by itself.
  if (client.dialect !== 'postgres') return;
  for (const table of SERIAL_TABLES) {
    await client.get(
      `SELECT setval(pg_get_serial_sequence('${table}', 'id'), COALESCE(MAX(id), 0) + 1, false) FROM ${table}`
    );
  }
}

/** Insert rows in batches. Table and column names must be trusted. */
export async function insertRows(
  target: SqlClient,
  table: string,
  columns: string[],
  rows: Array<Record<string, SqlParam>>
): Promise<void> {
  const batchSize = Math.max(1, Math.floor(MAX_PARAMS_PER_INSERT / columns.length));
  const rowPlaceholder = `(${columns.map(() => '?').join(', ')})`;
  for (let start = 0; start < rows.length; start += batchSize) {
    const batch = rows.slice(start, start + batchSize);
    const params = batch.flatMap((row) => columns.map((c) => row[c] ?? null));
    await target.run(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${batch.map(() => rowPlaceholder).join(', ')}`,
      ...params
    );
  }
}
