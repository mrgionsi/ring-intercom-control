import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import pg from 'pg';

import * as db from '../src/db.js';
import { toPgDdl, toPgPlaceholders, type DbOptions } from '../src/dbClient.js';
import { migrateSqliteToPostgres } from '../src/migrateSqliteToPostgres.js';

const APP_TABLES = [
  'device_health_history',
  'guest_link_templates',
  'login_audit',
  'login_attempts',
  'unlock_events',
  'guest_links',
  'ring_accounts',
  'user_tokens',
  'users',
  'settings'
];

function tempSqlitePath(name: string): string {
  return path.join(os.tmpdir(), `ring-intercom-${name}-${Date.now()}-${process.pid}.db`);
}

describe('dbClient helpers', () => {
  it('rewrites ? placeholders to $n outside quotes', () => {
    expect(toPgPlaceholders("SELECT * FROM t WHERE a = ? AND b = '?' AND c = ?")).toBe(
      "SELECT * FROM t WHERE a = $1 AND b = '?' AND c = $2"
    );
  });

  it('translates AUTOINCREMENT ids to SERIAL', () => {
    expect(toPgDdl('id INTEGER PRIMARY KEY AUTOINCREMENT,')).toBe('id SERIAL PRIMARY KEY,');
  });
});

/** Same behaviour checks for every supported database. */
function dataAccessSuite(name: string, options: () => DbOptions, reset: () => Promise<void>) {
  describe(`data access on ${name}`, () => {
    beforeAll(async () => {
      await reset();
      await db.initDb(options());
    });

    afterAll(async () => {
      await db.closeDb();
    });

    it('is idempotent across restarts', async () => {
      await db.closeDb();
      await db.initDb(options());
      expect(await db.getSetting('missing')).toBeNull();
    });

    it('upserts settings', async () => {
      await db.setSetting('k', 'v1');
      await db.setSetting('k', 'v2');
      expect(await db.getSetting('k')).toBe('v2');
    });

    it('manages users, ring accounts and tokens', async () => {
      const user = await db.createUser({ username: 'alice', passwordHash: 'hash' });
      expect(user.id).toBeTypeOf('number');
      expect(user.role).toBe('user');
      expect(user.disabled).toBe(0);

      const first = await db.createRingAccount(user.id, 'Home');
      const second = await db.createRingAccount(user.id, 'Office');
      expect(first.is_default).toBe(1);
      expect(second.is_default).toBe(0);

      await db.setRingAccountDefault(user.id, second.id);
      expect((await db.getDefaultRingAccountForUser(user.id))?.id).toBe(second.id);

      await db.setRingAccountToken(user.id, second.id, 'enc-token');
      expect(await db.getUserToken(user.id)).toBe('enc-token');
      expect((await db.getUserTokenStatus(user.id)).configured).toBe(true);

      await db.disableRingAccount(user.id, second.id);
      expect((await db.getDefaultRingAccountForUser(user.id))?.id).toBe(first.id);

      await db.updateUser(user.id, { firstName: 'Alice', disabled: 1 });
      const updated = await db.getUserById(user.id);
      expect(updated?.first_name).toBe('Alice');
      expect(updated?.disabled).toBe(1);

      const withTokens = await db.listUsersWithTokens();
      expect(withTokens.find((u) => u.id === user.id)).toBeDefined();

      await db.setLegacyUserToken(user.id, 'legacy-1');
      await db.setLegacyUserToken(user.id, 'legacy-2');
    });

    it('creates and queries guest links with camelCase fields', async () => {
      const user = await db.createUser({ username: 'bob', passwordHash: 'hash' });
      const account = await db.createRingAccount(user.id, 'Home');
      const now = new Date();
      const later = new Date(now.getTime() + 3600_000).toISOString();
      const link = await db.createGuestLink({
        token: 'tok-1',
        userId: user.id,
        ringAccountId: account.id,
        label: 'Courier',
        intercomId: 'ic-1',
        startsAt: now.toISOString(),
        expiresAt: later,
        maxUses: 2
      });
      expect(link).toMatchObject({
        token: 'tok-1',
        userId: user.id,
        ringAccountId: account.id,
        intercomId: 'ic-1',
        maxUses: 2,
        uses: 0,
        disabled: 0
      });

      await db.incrementGuestLinkUses(link.id);
      expect((await db.getGuestLinkByToken('tok-1'))?.uses).toBe(1);
      expect(
        await db.hasActiveGuestLinkWithLabel(user.id, 'Courier', now.toISOString(), account.id)
      ).toBe(true);
      expect(await db.listGuestLinksForUser(user.id)).toHaveLength(1);

      const newExpiry = new Date(now.getTime() + 7200_000).toISOString();
      const extended = await db.updateGuestLinkExpiresAt(link.id, user.id, newExpiry);
      expect(extended?.expiresAt).toBe(newExpiry);

      await db.disableGuestLink(link.id, user.id);
      expect((await db.getGuestLinkByIdForUser(link.id, user.id))?.disabled).toBe(1);
    });

    it('records unlock events, login data, templates and health samples', async () => {
      const user = await db.createUser({ username: 'carol', passwordHash: 'hash' });

      await db.recordUnlockEvent({ userId: user.id, intercomId: 'ic', source: 'user', success: true });
      await db.recordUnlockEvent({
        userId: user.id,
        intercomId: 'ic',
        source: 'user',
        success: false,
        errorMessage: 'boom'
      });
      expect(await db.countUnlockEventsForUser(user.id)).toBe(2);
      expect(typeof (await db.countUnlockEventsAll())).toBe('number');
      const events = await db.listUnlockEventsForUser(user.id, 1, 0);
      expect(events).toHaveLength(1);

      await db.recordLoginFailure('carol', 1, null);
      await db.recordLoginFailure('carol', 2, '2030-01-01T00:00:00.000Z');
      expect((await db.getLoginAttempt('carol'))?.failed_count).toBe(2);
      await db.clearLoginFailures('carol');
      expect((await db.getLoginAttempt('carol'))?.failed_count).toBe(0);
      expect(await db.listLoginAttempts()).not.toHaveLength(0);

      await db.recordLoginAudit({ username: 'carol', success: true, ip: '127.0.0.1' });
      expect((await db.listLoginAudit(10))[0]?.success).toBe(1);

      const tpl = await db.createGuestLinkTemplate({ userId: user.id, name: 'Day', durationHours: 24 });
      expect(await db.listGuestLinkTemplatesForUser(user.id)).toHaveLength(1);
      await db.deleteGuestLinkTemplate(tpl.id, user.id);
      expect(await db.listGuestLinkTemplatesForUser(user.id)).toHaveLength(0);

      await db.recordDeviceHealthSample({ userId: user.id, intercomId: 'ic', batteryPercent: 80 });
      expect((await db.getLastDeviceHealthSample(user.id, 'ic'))?.battery_percent).toBe(80);
      expect(await db.listDeviceHealthHistory(user.id, 'ic')).toHaveLength(1);
    });

    it('cascades user deletion', async () => {
      const user = await db.createUser({ username: 'dave', passwordHash: 'hash' });
      await db.createRingAccount(user.id, 'Home');
      await db.hardDeleteUser(user.id);
      expect(await db.getUserById(user.id)).toBeNull();
      expect(await db.listRingAccountsForUser(user.id)).toHaveLength(0);
    });

    it('promotes an existing user to admin', async () => {
      await db.createUser({ username: 'erin', passwordHash: 'hash' });
      const admin = await db.createAdminUserIfMissing('erin');
      expect(admin.role).toBe('admin');
      expect((await db.getUserByUsername('erin'))?.role).toBe('admin');
    });
  });
}

const sqlitePath = tempSqlitePath('suite');
dataAccessSuite(
  'SQLite',
  () => ({ client: 'sqlite', filename: sqlitePath }),
  async () => rmSync(sqlitePath, { force: true })
);
afterAll(() => rmSync(sqlitePath, { force: true }));

const pgUrl = process.env.TEST_DATABASE_URL;
if (pgUrl) {
  dataAccessSuite(
    'Postgres',
    () => ({ client: 'postgres', connectionString: pgUrl }),
    async () => {
      // TEST_DATABASE_URL must point to a throwaway database: app tables are dropped.
      const client = new pg.Client({ connectionString: pgUrl });
      await client.connect();
      await client.query(`DROP TABLE IF EXISTS ${APP_TABLES.join(', ')} CASCADE`);
      await client.end();
    }
  );
} else {
  describe.skip('data access on Postgres (set TEST_DATABASE_URL to run)', () => {
    it('skipped', () => {});
  });
}

describe('existing SQLite data files', () => {
  const legacyPath = tempSqlitePath('legacy');

  afterAll(async () => {
    await db.closeDb();
    rmSync(legacyPath, { force: true });
  });

  it('upgrades an old schema and keeps its data', async () => {
    // Shape of a database created by an early release.
    const legacy = await open({ filename: legacyPath, driver: sqlite3.Database });
    await legacy.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        created_at TEXT NOT NULL
      );
      CREATE TABLE user_tokens (
        user_id INTEGER PRIMARY KEY,
        refresh_token TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE guest_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token TEXT UNIQUE NOT NULL,
        label TEXT,
        intercom_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        max_uses INTEGER,
        uses INTEGER NOT NULL DEFAULT 0,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      INSERT INTO users (username, password_hash, role, created_at)
        VALUES ('old', 'h', 'user', '2024-01-01T00:00:00.000Z');
      INSERT INTO user_tokens (user_id, refresh_token, updated_at)
        VALUES (1, 'old-token', '2024-01-01T00:00:00.000Z');
    `);
    await legacy.close();

    await db.initDb({ client: 'sqlite', filename: legacyPath });

    const user = await db.getUserByUsername('old');
    expect(user?.disabled).toBe(0);
    expect(user?.first_name).toBeNull();
    expect(await db.getUserToken(user!.id)).toBe('old-token');
    expect(await db.listRingAccountsForUser(user!.id)).toHaveLength(1);
    const columns = await db.getDb().columnNames('guest_links');
    expect(columns).toEqual(expect.arrayContaining(['user_id', 'ring_account_id', 'starts_at']));
  });
});

describe('SQLite to Postgres data migration', () => {
  const sourcePath = tempSqlitePath('migrate-src');

  afterAll(async () => {
    await db.closeDb();
    rmSync(sourcePath, { force: true });
  });

  it('refuses a missing SQLite file without creating it', async () => {
    const missingPath = tempSqlitePath('missing');
    await expect(
      migrateSqliteToPostgres({ sqliteFile: missingPath, postgresUrl: 'postgres://unused' })
    ).rejects.toThrow(/not found/);
    expect(existsSync(missingPath)).toBe(false);
  });

  it.skipIf(!pgUrl)('copies all data, keeps ids and moves sequences on', async () => {
    // Seed a SQLite database through the normal data-access functions.
    await db.initDb({ client: 'sqlite', filename: sourcePath });
    await db.setSetting('rate_limit_guest_per_min', '5');
    const user = await db.createUser({ username: 'mig', passwordHash: 'hash', firstName: 'Mi' });
    const account = await db.createRingAccount(user.id, 'Home');
    await db.setRingAccountToken(user.id, account.id, 'enc');
    const link = await db.createGuestLink({
      token: 'mig-tok',
      userId: user.id,
      ringAccountId: account.id,
      intercomId: 'ic',
      startsAt: '2030-01-01T00:00:00.000Z',
      expiresAt: '2030-01-02T00:00:00.000Z'
    });
    await db.recordUnlockEvent({
      userId: user.id,
      intercomId: 'ic',
      source: 'guest',
      guestLinkId: link.id,
      success: true
    });
    await db.recordLoginFailure('mig', 1, null);
    await db.recordLoginAudit({ username: 'mig', success: false });
    await db.createGuestLinkTemplate({ userId: user.id, name: 'Day', durationHours: 24 });
    await db.recordDeviceHealthSample({ userId: user.id, intercomId: 'ic', rssi: -40 });
    await db.closeDb();

    const reset = new pg.Client({ connectionString: pgUrl });
    await reset.connect();
    await reset.query(`DROP TABLE IF EXISTS ${APP_TABLES.join(', ')} CASCADE`);
    await reset.end();

    const result = await migrateSqliteToPostgres({ sqliteFile: sourcePath, postgresUrl: pgUrl! });
    expect(result).toMatchObject({
      settings: 1,
      users: 1,
      ring_accounts: 1,
      guest_links: 1,
      unlock_events: 1,
      login_attempts: 1,
      login_audit: 1,
      guest_link_templates: 1,
      device_health_history: 1
    });

    await db.initDb({ client: 'postgres', connectionString: pgUrl });
    expect(await db.getSetting('rate_limit_guest_per_min')).toBe('5');
    const migrated = await db.getUserByUsername('mig');
    expect(migrated).toMatchObject({ id: user.id, first_name: 'Mi' });
    expect(await db.getRingAccountToken(user.id, account.id)).toBe('enc');
    expect((await db.getGuestLinkByToken('mig-tok'))?.id).toBe(link.id);
    expect(await db.countUnlockEventsForUser(user.id)).toBe(1);
    // New rows get ids after the copied ones.
    const next = await db.createUser({ username: 'after', passwordHash: 'hash' });
    expect(next.id).toBeGreaterThan(user.id);
    await db.closeDb();

    // A database with data is refused unless --replace is given.
    await expect(
      migrateSqliteToPostgres({ sqliteFile: sourcePath, postgresUrl: pgUrl! })
    ).rejects.toThrow(/already has data/);
    const replaced = await migrateSqliteToPostgres({
      sqliteFile: sourcePath,
      postgresUrl: pgUrl!,
      replace: true
    });
    expect(replaced.users).toBe(1);
  });
});
