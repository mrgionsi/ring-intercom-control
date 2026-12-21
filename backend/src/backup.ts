import { randomBytes } from 'crypto';
import { existsSync } from 'fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import { gunzip, gzip } from 'zlib';

import { decrypt, encrypt } from './crypto.js';
import { closeDb, getDb, initDb } from './db.js';
import { openSqlClient, type DbOptions, type SqlClient, type SqlParam } from './dbClient.js';
import {
  EDITABLE_LANGUAGES,
  getManagedInstructionsRoot,
  getManagedUsersDir,
  isUploadedImageName
} from './guestInstructionsStore.js';
import {
  insertRows,
  MIGRATED_TABLES,
  resetSequences
} from './migrateSqliteToPostgres.js';

/**
 * Backup format: gzipped JSON with every app table and the guest instructions
 * edited in the app. It does not depend on the database type, so a SQLite
 * backup can be restored into Postgres and the other way round.
 */
const FORMAT = 'ring-intercom-control-backup';
const FORMAT_VERSION = 1;

type Row = Record<string, SqlParam>;

type Backup = {
  format: typeof FORMAT;
  version: number;
  createdAt: string;
  /** Encrypted with MASTER_KEY, to detect a restore with a different key. */
  masterKeyCheck: string;
  tables: Record<string, Row[]>;
  /** Paths below the managed `users` folder, with base64 contents. */
  instructionFiles: Array<{ path: string; data: string }>;
};

export type BackupSummary = { tables: Record<string, number>; instructionFiles: number };

function summarize(backup: Backup): BackupSummary {
  return {
    tables: Object.fromEntries(
      Object.entries(backup.tables).map(([table, rows]) => [table, rows.length])
    ),
    instructionFiles: backup.instructionFiles.length
  };
}

/** Accept only the files the app itself writes: `<userId>/<lang>.html` and images. */
function isInstructionFilePath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const [userId, name, ...rest] = value.split('/');
  return (
    rest.length === 0 &&
    /^[1-9]\d*$/.test(userId) &&
    name !== undefined &&
    (isUploadedImageName(name) || EDITABLE_LANGUAGES.some((lang) => name === `${lang}.html`))
  );
}

async function readInstructionFiles(usersDir: string): Promise<Backup['instructionFiles']> {
  if (!existsSync(usersDir)) return [];
  const files: Backup['instructionFiles'] = [];
  for (const user of await readdir(usersDir, { withFileTypes: true })) {
    if (!user.isDirectory()) continue;
    for (const name of await readdir(path.join(usersDir, user.name))) {
      const relative = `${user.name}/${name}`;
      if (!isInstructionFilePath(relative)) continue;
      const data = await readFile(path.join(usersDir, user.name, name));
      files.push({ path: relative, data: data.toString('base64') });
    }
  }
  return files;
}

/** Read everything into one compressed file. Safe while the backend is running. */
export async function createBackup(
  options: DbOptions,
  instructionsRoot: string = getManagedInstructionsRoot()
): Promise<{ data: Buffer; summary: BackupSummary }> {
  if (options.client === 'sqlite' && !existsSync(options.filename)) {
    throw new Error(`SQLite database not found: ${options.filename}`);
  }
  const client = await openSqlClient(
    options.client === 'sqlite' ? { ...options, readonly: true } : options
  );
  try {
    // One transaction, so that all tables are from the same moment.
    const tables = await client.transaction(async (tx) => {
      if (tx.dialect === 'postgres') {
        await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      }
      const out: Backup['tables'] = {};
      for (const table of MIGRATED_TABLES) {
        if (await tx.tableExists(table)) {
          out[table] = await tx.all<Row>(`SELECT * FROM ${table}`);
        }
      }
      return out;
    });
    if (!tables.users) {
      throw new Error('This is not a Ring Intercom Control database (no users table)');
    }
    const backup: Backup = {
      format: FORMAT,
      version: FORMAT_VERSION,
      createdAt: new Date().toISOString(),
      masterKeyCheck: encrypt(FORMAT),
      tables,
      instructionFiles: await readInstructionFiles(getManagedUsersDir(instructionsRoot))
    };
    return {
      data: await promisify(gzip)(JSON.stringify(backup)),
      summary: summarize(backup)
    };
  } finally {
    await client.close();
  }
}

async function parseBackup(data: Buffer): Promise<Backup> {
  let backup: Backup;
  try {
    backup = JSON.parse((await promisify(gunzip)(data)).toString('utf8'));
  } catch {
    throw new Error('Not a valid backup file, or it is damaged');
  }
  if (backup?.format !== FORMAT || !backup.tables?.users) {
    throw new Error('Not a Ring Intercom Control backup');
  }
  if (backup.version !== FORMAT_VERSION) {
    throw new Error(`Backup version ${backup.version} is not supported by this release`);
  }
  if (!backup.instructionFiles.every((file) => isInstructionFilePath(file.path))) {
    throw new Error('The backup contains an unexpected file path');
  }
  return backup;
}

function sameMasterKey(backup: Backup): boolean {
  try {
    return decrypt(backup.masterKeyCheck) === FORMAT;
  } catch {
    return false;
  }
}

export type RestoreOptions = {
  data: Buffer;
  database: DbOptions;
  instructionsRoot?: string;
  /** SQLite session store, whose logins must not outlive the restore. */
  sessionDbFile?: string;
  /** Delete existing data instead of refusing to run. */
  replace?: boolean;
  /** Restore even though the Ring tokens cannot be decrypted with this MASTER_KEY. */
  ignoreMasterKey?: boolean;
};

/**
 * Replace the app's data with a backup. The backend must not be running.
 * The database part is one transaction, so a failure leaves it unchanged.
 */
export async function restoreBackup(options: RestoreOptions): Promise<BackupSummary> {
  const backup = await parseBackup(options.data);
  if (!options.ignoreMasterKey && !sameMasterKey(backup)) {
    throw new Error(
      'This backup was made with a different MASTER_KEY, so its Ring tokens cannot be decrypted. ' +
        'Set the original key, or pass --ignore-master-key and reconnect the Ring accounts afterwards.'
    );
  }

  const usersDir = getManagedUsersDir(options.instructionsRoot ?? getManagedInstructionsRoot());
  const stagingDir = `${usersDir}.restore-${randomBytes(4).toString('hex')}`;
  await initDb(options.database);
  try {
    const db = getDb();
    if (!options.replace) await assertEmpty(db, usersDir);

    // Write the files next to their final place first: this is what can fail
    // (disk full, permissions), and it must do so before the data changes.
    await mkdir(stagingDir, { recursive: true });
    for (const file of backup.instructionFiles) {
      const target = path.join(stagingDir, file.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, Buffer.from(file.data, 'base64'));
    }

    await db.transaction(async (tx) => {
      for (const table of [...MIGRATED_TABLES].reverse()) {
        await tx.run(`DELETE FROM ${table}`);
      }
      // Logins refer to user ids, which may now belong to someone else.
      if (await tx.tableExists('session')) await tx.run('DELETE FROM session');
      for (const [table, rows] of Object.entries(backup.tables)) {
        await restoreTable(tx, table, rows);
      }
      await resetSequences(tx);
    });
    await clearSqliteSessions(options.sessionDbFile);

    await rm(usersDir, { recursive: true, force: true });
    await rename(stagingDir, usersDir);
    return summarize(backup);
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
    await closeDb();
  }
}

async function assertEmpty(db: SqlClient, usersDir: string): Promise<void> {
  const used: string[] = [];
  for (const table of MIGRATED_TABLES) {
    const row = await db.get<{ count: number }>(`SELECT COUNT(1) AS count FROM ${table}`);
    if (row?.count) used.push(`${table}: ${row.count}`);
  }
  if ((await readInstructionFiles(usersDir)).length > 0) used.push('guest instructions');
  if (used.length > 0) {
    throw new Error(
      `There is already data here (${used.join(', ')}). Pass --replace to delete it and restore the backup.`
    );
  }
}

async function restoreTable(tx: SqlClient, table: string, rows: Row[]): Promise<void> {
  if (rows.length === 0) return;
  // Names come from the file and are used in SQL, so only accept known ones.
  const known = (MIGRATED_TABLES as readonly string[]).includes(table)
    ? await tx.columnNames(table)
    : [];
  const columns = Object.keys(rows[0]);
  const unknown = columns.filter((column) => !known.includes(column));
  if (unknown.length > 0) {
    throw new Error(
      `The backup has data this release does not know (${table}: ${unknown.join(', ')}). ` +
        'Restore it with the release that made it, or a newer one.'
    );
  }
  await insertRows(tx, table, columns, rows);
}

async function clearSqliteSessions(file: string | undefined): Promise<void> {
  if (!file || !existsSync(file)) return;
  const client = await openSqlClient({ client: 'sqlite', filename: file });
  try {
    if (await client.tableExists('sessions')) await client.run('DELETE FROM sessions');
  } finally {
    await client.close();
  }
}
