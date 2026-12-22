import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

import * as db from '../src/db.js';
import { openSqlClient } from '../src/dbClient.js';
import { MIGRATED_TABLES, migrateSqliteToPostgres } from '../src/migrateSqliteToPostgres.js';
import { dropSchema, freshSchema, hasPg, schemaQuery } from './helpers/pg.js';

const run = promisify(execFile);
const files: string[] = [];
const schemas: string[] = [];

function tempSqlitePath(name: string): string {
  const file = path.join(os.tmpdir(), `ring-intercom-mig-${name}-${Date.now()}-${process.pid}.db`);
  files.push(file);
  return file;
}

async function newTarget(name: string): Promise<string> {
  const url = await freshSchema(`mig_${name}`);
  schemas.push(url);
  return url;
}

const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

async function rowCounts(url: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of MIGRATED_TABLES) {
    const exists = await schemaQuery(url, 'SELECT to_regclass($1) AS t', [table]);
    counts[table] = exists.rows[0].t
      ? (await schemaQuery(url, `SELECT COUNT(*)::int AS n FROM ${table}`)).rows[0].n
      : 0;
  }
  return counts;
}

/** A SQLite database with at least one row in every table, built through the app's own functions. */
async function seedFullSqlite(file: string) {
  await db.initDb({ client: 'sqlite', filename: file });
  await db.setSetting('rate_limit_guest_per_min', '5');
  const user = await db.createUser({ username: 'mig', passwordHash: 'hash', firstName: 'Mi', structure: 'HQ' });
  const second = await db.createUser({ username: 'mig2', passwordHash: 'hash2', role: 'admin' });
  const account = await db.createRingAccount(user.id, 'Home');
  await db.setRingAccountToken(user.id, account.id, 'enc');
  await db.setLegacyUserToken(second.id, 'legacy');
  const link = await db.createGuestLink({
    token: 'mig-tok',
    userId: user.id,
    ringAccountId: account.id,
    label: "O'Brien ?",
    intercomId: 'ic',
    startsAt: '2030-01-01T00:00:00.000Z',
    expiresAt: '2030-01-02T00:00:00.000Z',
    maxUses: 3
  });
  await db.incrementGuestLinkUses(link.id);
  await db.recordUnlockEvent({ userId: user.id, intercomId: 'ic', source: 'guest', guestLinkId: link.id, success: true });
  await db.recordUnlockEvent({ userId: user.id, intercomId: 'ic', source: 'user', success: false, errorMessage: 'x' });
  await db.recordLoginFailure('mig', 2, '2030-01-01T00:00:00.000Z');
  await db.recordLoginAudit({ username: 'mig', success: false, ip: '::1', userAgent: 'ua' });
  await db.createGuestLinkTemplate({ userId: user.id, name: 'Day', durationHours: 24, maxUses: 1 });
  await db.recordDeviceHealthSample({ userId: user.id, intercomId: 'ic', batteryPercent: 90, rssi: -40, otaStatus: 'ok' });
  await db.savePushSubscription({ userId: user.id, endpoint: 'https://fcm.googleapis.com/x', p256dh: 'p', auth: 'a', language: 'it' });
  await db.closeDb();
  return { user, second, account, link };
}

afterAll(async () => {
  await db.closeDb();
  for (const file of files) rmSync(file, { force: true });
  for (const url of schemas) await dropSchema(url);
});

describe('migration input checks (no Postgres needed)', () => {
  it('refuses a missing SQLite file without creating it', async () => {
    const missing = tempSqlitePath('missing');
    await expect(
      migrateSqliteToPostgres({ sqliteFile: missing, postgresUrl: 'postgres://unused@127.0.0.1:1/x' })
    ).rejects.toThrow(/not found/);
    expect(existsSync(missing)).toBe(false);
  });

  it('lists the tables in foreign-key order', () => {
    const order = [...MIGRATED_TABLES];
    expect(order.indexOf('users')).toBeLessThan(order.indexOf('ring_accounts'));
    expect(order.indexOf('ring_accounts')).toBeLessThan(order.indexOf('guest_links'));
    expect(order.indexOf('guest_links')).toBeLessThan(order.indexOf('unlock_events'));
    expect(order).toHaveLength(11);
  });
});

describe.skipIf(!hasPg)('SQLite to Postgres migration', () => {
  let source = '';
  let seeded: Awaited<ReturnType<typeof seedFullSqlite>>;

  beforeAll(async () => {
    source = tempSqlitePath('full');
    seeded = await seedFullSqlite(source);
  });

  it('copies every table row for row, keeping ids and values', async () => {
    const target = await newTarget('full');
    const before = sha(source);
    const progress: string[] = [];
    const result = await migrateSqliteToPostgres({
      sqliteFile: source,
      postgresUrl: target,
      onProgress: (m) => progress.push(m)
    });
    expect(result).toEqual({
      settings: 1,
      users: 2,
      user_tokens: 1,
      ring_accounts: 1,
      guest_links: 1,
      unlock_events: 2,
      login_attempts: 1,
      login_audit: 1,
      guest_link_templates: 1,
      device_health_history: 1,
      push_subscriptions: 1
    });
    expect(progress).toHaveLength(11);
    // The source file is not modified.
    expect(sha(source)).toBe(before);

    // Compare every row of every table between the two databases.
    const sqlite = await openSqlClient({ client: 'sqlite', filename: source, readonly: true });
    const postgres = await openSqlClient({ client: 'postgres', connectionString: target });
    try {
      for (const table of MIGRATED_TABLES) {
        const order = table === 'settings' ? 'key' : table === 'login_attempts' ? 'username' : table === 'user_tokens' ? 'user_id' : 'id';
        const a = await sqlite.all(`SELECT * FROM ${table} ORDER BY ${order}`);
        const b = await postgres.all(`SELECT * FROM ${table} ORDER BY ${order}`);
        expect(b, table).toEqual(a);
      }
    } finally {
      await sqlite.close();
      await postgres.close();
    }

    // The app works on the migrated data.
    await db.initDb({ client: 'postgres', connectionString: target });
    expect(await db.getSetting('rate_limit_guest_per_min')).toBe('5');
    expect(await db.getUserByUsername('mig')).toMatchObject({ id: seeded.user.id, first_name: 'Mi', structure: 'HQ' });
    expect(await db.getRingAccountToken(seeded.user.id, seeded.account.id)).toBe('enc');
    expect(await db.getUserToken(seeded.second.id)).toBe('legacy');
    expect(await db.getGuestLinkByToken('mig-tok')).toMatchObject({ id: seeded.link.id, uses: 1, label: "O'Brien ?" });
    expect((await db.listUnlockEventsForUser(seeded.user.id)).map((e) => e.guest_link_id)).toContain(seeded.link.id);
    await db.closeDb();
  });

  it('moves every id sequence past the copied rows', async () => {
    const target = await newTarget('seq');
    await migrateSqliteToPostgres({ sqliteFile: source, postgresUrl: target });
    await db.initDb({ client: 'postgres', connectionString: target });
    const user = await db.createUser({ username: 'after', passwordHash: 'h' });
    const account = await db.createRingAccount(user.id, 'A');
    const link = await db.createGuestLink({
      token: 'after-tok',
      userId: user.id,
      ringAccountId: account.id,
      intercomId: 'ic',
      startsAt: '2030-01-01T00:00:00.000Z',
      expiresAt: '2030-01-02T00:00:00.000Z'
    });
    const template = await db.createGuestLinkTemplate({ userId: user.id, name: 'X', durationHours: 1 });
    await db.recordUnlockEvent({ userId: user.id, intercomId: 'ic', source: 'user', success: true });
    await db.recordLoginAudit({ username: 'after', success: true });
    await db.recordDeviceHealthSample({ userId: user.id, intercomId: 'ic' });
    expect(user.id).toBeGreaterThan(seeded.second.id);
    expect(account.id).toBeGreaterThan(seeded.account.id);
    expect(link.id).toBeGreaterThan(seeded.link.id);
    expect(template.id).toBeGreaterThan(1);
    const [event] = await db.listUnlockEventsForUser(user.id);
    expect(event.id).toBeGreaterThan(2);
    expect((await db.listLoginAudit(1))[0].id).toBeGreaterThan(1);
    expect((await db.getLastDeviceHealthSample(user.id, 'ic'))?.id).toBeGreaterThan(1);
    await db.closeDb();
  });

  it('starts sequences at 1 for empty tables', async () => {
    const empty = tempSqlitePath('empty');
    await db.initDb({ client: 'sqlite', filename: empty });
    await db.closeDb();
    const target = await newTarget('empty');
    const result = await migrateSqliteToPostgres({ sqliteFile: empty, postgresUrl: target });
    expect(Object.values(result).every((n) => n === 0)).toBe(true);
    await db.initDb({ client: 'postgres', connectionString: target });
    expect((await db.createUser({ username: 'first', passwordHash: 'h' })).id).toBe(1);
    await db.closeDb();
  });

  it('creates the schema in a database that has none', async () => {
    const target = await newTarget('noschema');
    expect((await schemaQuery(target, "SELECT to_regclass('users') AS t")).rows[0].t).toBeNull();
    await migrateSqliteToPostgres({ sqliteFile: source, postgresUrl: target });
    expect((await schemaQuery(target, "SELECT to_regclass('users') AS t")).rows[0].t).not.toBeNull();
  });

  it('refuses a target that already has data, naming the tables', async () => {
    const target = await newTarget('nonempty');
    await db.initDb({ client: 'postgres', connectionString: target });
    await db.createUser({ username: 'existing', passwordHash: 'h' });
    await db.setSetting('x', 'y');
    await db.closeDb();
    await expect(migrateSqliteToPostgres({ sqliteFile: source, postgresUrl: target })).rejects.toThrow(
      /already has data \(settings: 1, users: 1\).*--replace/
    );
    // Nothing changed.
    const counts = await rowCounts(target);
    expect(counts.users).toBe(1);
    expect(counts.guest_links).toBe(0);
  });

  it('replaces existing data with --replace and restarts ids', async () => {
    const target = await newTarget('replace');
    await db.initDb({ client: 'postgres', connectionString: target });
    for (let i = 0; i < 5; i += 1) await db.createUser({ username: `old-${i}`, passwordHash: 'h' });
    await db.closeDb();
    const progress: string[] = [];
    const result = await migrateSqliteToPostgres({
      sqliteFile: source,
      postgresUrl: target,
      replace: true,
      onProgress: (m) => progress.push(m)
    });
    expect(result.users).toBe(2);
    expect(progress[0]).toMatch(/Deleting existing Postgres data/);
    const users = await schemaQuery(target, 'SELECT username FROM users ORDER BY id');
    expect(users.rows.map((r) => r.username)).toEqual(['mig', 'mig2']);
    await db.initDb({ client: 'postgres', connectionString: target });
    expect((await db.createUser({ username: 'next', passwordHash: 'h' })).id).toBe(3);
    await db.closeDb();
  });

  it('copies large tables in several batches', async () => {
    const big = tempSqlitePath('big');
    await db.initDb({ client: 'sqlite', filename: big });
    const user = await db.createUser({ username: 'big', passwordHash: 'h' });
    // 9000 rows x 8 columns needs more than one 30000-parameter INSERT.
    await db.getDb().run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9000)
       INSERT INTO unlock_events (user_id, intercom_id, source, success, created_at)
       SELECT ?, 'ic-' || i, 'user', i % 2, '2024-01-01T00:00:00.000Z' FROM n`,
      user.id
    );
    await db.closeDb();
    const target = await newTarget('big');
    const result = await migrateSqliteToPostgres({ sqliteFile: big, postgresUrl: target });
    expect(result.unlock_events).toBe(9000);
    const check = await schemaQuery(
      target,
      'SELECT COUNT(DISTINCT intercom_id)::int AS n, SUM(success)::int AS ok, MAX(id)::int AS max FROM unlock_events'
    );
    expect(check.rows[0]).toEqual({ n: 9000, ok: 4500, max: 9000 });
  }, 60_000);

  it('copies a database without the optional newer tables', async () => {
    // Users/settings only, as in a very early release; missing tables count as 0 rows.
    const minimal = tempSqlitePath('minimal');
    const client = await openSqlClient({ client: 'sqlite', filename: minimal });
    await client.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        created_at TEXT NOT NULL
      );
      INSERT INTO users (username, password_hash, created_at) VALUES ('early', 'h', '2023-01-01T00:00:00.000Z');
    `);
    await client.close();
    const target = await newTarget('minimal');
    const result = await migrateSqliteToPostgres({ sqliteFile: minimal, postgresUrl: target });
    expect(result.users).toBe(1);
    expect(result.guest_links).toBe(0);
    expect(result.device_health_history).toBe(0);
    // Columns missing in the source get their Postgres defaults.
    const user = await schemaQuery(target, "SELECT disabled, first_name FROM users WHERE username = 'early'");
    expect(user.rows[0]).toEqual({ disabled: 0, first_name: null });
  });

  it('refuses a SQLite file that is not an app database, writing nothing', async () => {
    const foreign = tempSqlitePath('foreign');
    const client = await openSqlClient({ client: 'sqlite', filename: foreign });
    await client.exec('CREATE TABLE something_else (x INTEGER)');
    await client.close();
    const target = await newTarget('foreign');
    await expect(migrateSqliteToPostgres({ sqliteFile: foreign, postgresUrl: target })).rejects.toThrow(
      /does not look like a Ring Intercom Control database/
    );
    expect(Object.values(await rowCounts(target)).every((n) => n === 0)).toBe(true);
  });

  it('rolls back everything when a row cannot be copied', async () => {
    // An orphan row (left behind with foreign keys off) violates a Postgres constraint
    // after earlier tables were already copied in the same transaction.
    const broken = tempSqlitePath('broken');
    await seedFullSqlite(broken);
    const client = await openSqlClient({ client: 'sqlite', filename: broken });
    await client.exec('PRAGMA foreign_keys = OFF');
    await client.run(
      `INSERT INTO device_health_history (user_id, intercom_id, created_at) VALUES (?, 'ic', '2024-01-01T00:00:00.000Z')`,
      424242
    );
    await client.close();
    const before = sha(broken);
    const target = await newTarget('broken');
    await expect(migrateSqliteToPostgres({ sqliteFile: broken, postgresUrl: target })).rejects.toThrow(
      /foreign key/i
    );
    expect(Object.values(await rowCounts(target)).every((n) => n === 0)).toBe(true);
    expect(sha(broken)).toBe(before);
  });

  it('fails cleanly when Postgres is unreachable, leaving the SQLite file unchanged', async () => {
    const before = sha(source);
    await expect(
      migrateSqliteToPostgres({ sqliteFile: source, postgresUrl: 'postgres://nobody@127.0.0.1:1/none' })
    ).rejects.toThrow();
    expect(sha(source)).toBe(before);
    // The module-level connection was cleaned up, so the app can open a DB again.
    await db.initDb({ client: 'sqlite', filename: tempSqlitePath('after-fail') });
    await db.closeDb();
  });

  describe('command line', () => {
    const tsx = path.resolve('node_modules/.bin/tsx');
    const script = path.resolve('src/scripts/migrate-sqlite-to-postgres.ts');
    const cli = (args: string[], env: NodeJS.ProcessEnv = {}) =>
      run(tsx, [script, ...args], { env: { ...process.env, ...env }, timeout: 60_000 });

    it('prints usage with --help', async () => {
      const { stdout } = await cli(['--help']);
      expect(stdout).toMatch(/Usage: migrate-sqlite-to-postgres/);
    });

    it('exits 1 on unknown arguments', async () => {
      await expect(cli(['--bogus'])).rejects.toMatchObject({ code: 1 });
    });

    it('exits 1 with a clear message when the source is missing', async () => {
      const err = await cli(['--from', tempSqlitePath('cli-missing'), '--to', 'postgres://x@127.0.0.1:1/x']).catch(
        (e) => e
      );
      expect(err.code).toBe(1);
      expect(err.stderr).toMatch(/Migration failed: SQLite database not found/);
      expect(err.stderr).toMatch(/No data was written to Postgres/);
    });

    it('copies data, redacting the password in its output', async () => {
      const target = await newTarget('cli');
      // Keep the real password when the test database has one (CI); otherwise
      // add one, which trust-auth servers ignore.
      const withPassword = new URL(target);
      if (!withPassword.password) withPassword.password = 's3cret-pw';
      const password = decodeURIComponent(withPassword.password);
      const { stdout } = await cli(['--from', source, '--to', withPassword.toString()]);
      expect(stdout).not.toContain(`:${password}@`);
      expect(stdout).toContain(`//${decodeURIComponent(withPassword.username)}:***@`);
      expect(stdout).toMatch(/users: 2 rows/);
      expect(stdout).toMatch(/Done: 13 rows copied/);
      expect((await rowCounts(target)).users).toBe(2);
    });

    it('defaults to DB_PATH and DATABASE_URL', async () => {
      const target = await newTarget('cli_env');
      const { stdout } = await cli([], { DB_PATH: source, DATABASE_URL: target });
      expect(stdout).toContain(`Copying ${source}`);
      expect((await rowCounts(target)).guest_links).toBe(1);
    });

    it('refuses a non-empty target, then succeeds with --replace', async () => {
      const target = await newTarget('cli_replace');
      await cli(['--from', source, '--to', target]);
      const err = await cli(['--from', source, '--to', target]).catch((e) => e);
      expect(err.code).toBe(1);
      expect(err.stderr).toMatch(/already has data/);
      const { stdout } = await cli(['--from', source, '--to', target, '--replace']);
      expect(stdout).toMatch(/Deleting existing Postgres data/);
    });
  });
});
