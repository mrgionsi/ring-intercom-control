import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { gunzipSync, gzipSync } from 'zlib';

import { createBackup, restoreBackup } from '../src/backup.js';
import * as db from '../src/db.js';
import { openSqlClient, type DbOptions } from '../src/dbClient.js';
import { MIGRATED_TABLES } from '../src/migrateSqliteToPostgres.js';
import { dropSchema, freshSchema, hasPg } from './helpers/pg.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'ring-intercom-backup-'));
const schemas: string[] = [];
let seq = 0;

afterAll(async () => {
  await db.closeDb();
  rmSync(dir, { recursive: true, force: true });
  for (const url of schemas) await dropSchema(url);
});

type Install = { database: DbOptions; root: string };

async function install(kind: 'sqlite' | 'postgres'): Promise<Install> {
  const home = path.join(dir, String(++seq));
  mkdirSync(home);
  const root = path.join(home, 'instructions');
  if (kind === 'sqlite') {
    return { database: { client: 'sqlite', filename: path.join(home, 'data.db') }, root };
  }
  const url = await freshSchema(`backup_${seq}`);
  schemas.push(url);
  return { database: { client: 'postgres', connectionString: url }, root };
}

const IMAGE = 'img-0123456789abcdef.png';
const IMAGE_BYTES = Buffer.from([0, 255, 128, 10]);

async function seed({ database, root }: Install, name = 'ann') {
  await db.initDb(database);
  await db.setSetting('rate_limit_guest_per_min', '7');
  await db.createUser({ username: `${name}-deleted`, passwordHash: 'h' });
  const user = await db.createUser({ username: name, passwordHash: 'h', firstName: "O'Néill" });
  await db.hardDeleteUser(user.id - 1); // ids with a gap
  const account = await db.createRingAccount(user.id, 'Home');
  const link = await db.createGuestLink({
    token: `${name}-tok`,
    userId: user.id,
    ringAccountId: account.id,
    intercomId: 'ic',
    startsAt: '2030-01-01T00:00:00.000Z',
    expiresAt: '2030-01-02T00:00:00.000Z'
  });
  await db.recordUnlockEvent({ userId: user.id, intercomId: 'ic', source: 'guest', guestLinkId: link.id, success: true });
  await db.closeDb();
  const files = path.join(root, 'users', String(user.id));
  mkdirSync(files, { recursive: true });
  writeFileSync(path.join(files, 'en.html'), `<p>${name}</p>`);
  writeFileSync(path.join(files, IMAGE), IMAGE_BYTES);
  writeFileSync(path.join(files, 'leftover.tmp'), 'x');
  return user;
}

async function dump(database: DbOptions) {
  const client = await openSqlClient(database);
  try {
    const out: Record<string, unknown[]> = {};
    for (const table of MIGRATED_TABLES) {
      const rows = await client.all<Record<string, unknown>>(`SELECT * FROM ${table}`);
      out[table] = rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    }
    return out;
  } finally {
    await client.close();
  }
}

const restore = (to: Install, data: Buffer, options = {}) =>
  restoreBackup({ data, database: to.database, instructionsRoot: to.root, ...options });

const kinds: Array<'sqlite' | 'postgres'> = hasPg ? ['sqlite', 'postgres'] : ['sqlite'];
const pairs = kinds.flatMap((from) => kinds.map((to) => [from, to] as const));

describe.each(pairs)('backup from %s, restore to %s', (from, to) => {
  it('restores every row and instruction file into an empty install', async () => {
    const source = await install(from);
    const user = await seed(source);
    const { data, summary } = await createBackup(source.database, source.root);
    expect(summary).toMatchObject({ instructionFiles: 2, tables: { users: 1, guest_links: 1 } });

    const target = await install(to);
    expect(await restore(target, data)).toEqual(summary);
    expect(await dump(target.database)).toEqual(await dump(source.database));
    const files = path.join(target.root, 'users', String(user.id));
    expect(readFileSync(path.join(files, 'en.html'), 'utf8')).toBe('<p>ann</p>');
    expect(readFileSync(path.join(files, IMAGE))).toEqual(IMAGE_BYTES);
    expect(existsSync(path.join(files, 'leftover.tmp'))).toBe(false);

    // New rows continue after the restored ids.
    await db.initDb(target.database);
    expect((await db.createUser({ username: 'new', passwordHash: 'h' })).id).toBeGreaterThan(user.id);
    await db.closeDb();
  });

  it('needs --replace over existing data, and then leaves none of it', async () => {
    const source = await install(from);
    await seed(source);
    const { data } = await createBackup(source.database, source.root);
    const target = await install(to);
    await seed(target, 'old');
    const before = await dump(target.database);
    await expect(restore(target, data)).rejects.toThrow(/already data here \(.*users: 1.*--replace/);
    expect(await dump(target.database)).toEqual(before);
    await restore(target, data, { replace: true });
    expect(await dump(target.database)).toEqual(await dump(source.database));
  });
});

describe('restore safety', () => {
  let source: Install;
  let data: Buffer;
  const tampered = (change: (backup: any) => void) => {
    const backup = JSON.parse(gunzipSync(data).toString());
    change(backup);
    return gzipSync(JSON.stringify(backup));
  };

  beforeAll(async () => {
    source = await install('sqlite');
    await seed(source);
    ({ data } = await createBackup(source.database, source.root));
  });

  it('keeps existing data when the backup cannot be restored', async () => {
    const target = await install('sqlite');
    const user = await seed(target, 'old');
    const before = await dump(target.database);
    const bad: Array<[Buffer, RegExp]> = [
      [Buffer.from('nope'), /Not a valid backup/],
      [data.subarray(0, data.length / 2), /Not a valid backup/],
      [gzipSync('{"a":1}'), /Not a Ring Intercom Control backup/],
      [tampered((b) => (b.version = 99)), /version 99 is not supported/],
      [tampered((b) => (b.tables.users[0].future = 1)), /users: future/],
      [tampered((b) => (b.tables['users; DROP TABLE users'] = [{ id: 1 }])), /does not know/],
      [tampered((b) => (b.tables.guest_links[0].user_id = 999)), /FOREIGN KEY/i],
      [tampered((b) => (b.instructionFiles[0].path = '../../evil.html')), /unexpected file path/],
      [tampered((b) => (b.masterKeyCheck = 'AAAA')), /different MASTER_KEY/]
    ];
    for (const [file, message] of bad) {
      await expect(restore(target, file, { replace: true })).rejects.toThrow(message);
    }
    expect(await dump(target.database)).toEqual(before);
    expect(readFileSync(path.join(target.root, 'users', String(user.id), 'en.html'), 'utf8')).toBe('<p>old</p>');
  });

  it('restores with another MASTER_KEY when told to', async () => {
    const target = await install('sqlite');
    await restore(target, tampered((b) => (b.masterKeyCheck = 'AAAA')), { ignoreMasterKey: true });
    expect((await dump(target.database)).users).toHaveLength(1);
  });

  it('ends existing logins', async () => {
    const target = await install('sqlite');
    const sessionDbFile = path.join(path.dirname(target.root), 'session.db');
    const sessions = await openSqlClient({ client: 'sqlite', filename: sessionDbFile });
    await sessions.exec("CREATE TABLE sessions (sid TEXT); INSERT INTO sessions VALUES ('s')");
    await sessions.close();
    await restore(target, data, { sessionDbFile });
    const after = await openSqlClient({ client: 'sqlite', filename: sessionDbFile });
    expect(await after.all('SELECT * FROM sessions')).toEqual([]);
    await after.close();
  });

  it('refuses to back up a missing SQLite file without creating it', async () => {
    const filename = path.join(dir, 'missing.db');
    await expect(createBackup({ client: 'sqlite', filename }, dir)).rejects.toThrow(/not found/);
    expect(existsSync(filename)).toBe(false);
  });
});

describe('backup and restore commands', () => {
  const run = (script: string, args: string[], home: string) =>
    promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', path.resolve('src/scripts', script), ...args],
      {
        env: {
          ...process.env,
          DB_CLIENT: 'sqlite',
          DB_PATH: path.join(home, 'data.db'),
          GUEST_INSTRUCTIONS_DATA_DIR: path.join(home, 'instructions')
        },
        encoding: 'buffer'
      }
    );

  it('round-trips, with only the backup on standard output', async () => {
    const source = await install('sqlite');
    await seed(source);
    const { stdout, stderr } = await run('backup.ts', [], path.dirname(source.root));
    expect(JSON.parse(gunzipSync(stdout).toString()).tables.users).toHaveLength(1);
    expect(stderr.toString()).toMatch(/Backup complete/);

    const file = path.join(dir, 'cli.backup.gz');
    await run('backup.ts', ['--out', file], path.dirname(source.root));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await expect(run('backup.ts', ['--out', file], path.dirname(source.root))).rejects.toMatchObject({ code: 1 });

    const target = await install('sqlite');
    const restored = await run('restore.ts', ['--from', file], path.dirname(target.root));
    expect(restored.stdout.toString()).toMatch(/users: 1 rows[\s\S]*Restore complete/);
    expect(await dump(target.database)).toEqual(await dump(source.database));
  });

  it('exits 1 on unknown options', async () => {
    await expect(run('backup.ts', ['--bogus'], dir)).rejects.toMatchObject({ code: 1 });
    await expect(run('restore.ts', ['--bogus'], dir)).rejects.toMatchObject({ code: 1 });
  });
});
