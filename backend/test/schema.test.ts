import { afterAll, describe, expect, it } from 'vitest';
import { rmSync } from 'fs';
import os from 'os';
import path from 'path';

import * as db from '../src/db.js';
import { openSqlClient, type DbOptions } from '../src/dbClient.js';
import { dropSchema, freshSchema, hasPg, schemaQuery } from './helpers/pg.js';

const APP_TABLES = [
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
];

const created: Array<() => Promise<void>> = [];
afterAll(async () => {
  await db.closeDb();
  for (const cleanup of created) await cleanup();
});

/** A new empty database of the given kind; cleaned up after the file. */
async function emptyDb(kind: 'sqlite' | 'postgres', name: string): Promise<DbOptions> {
  if (kind === 'sqlite') {
    const file = path.join(os.tmpdir(), `ring-intercom-schema-${name}-${Date.now()}-${process.pid}.db`);
    created.push(async () => rmSync(file, { force: true }));
    return { client: 'sqlite', filename: file };
  }
  const url = await freshSchema(`schema_${name}`);
  created.push(() => dropSchema(url));
  return { client: 'postgres', connectionString: url };
}

/** Create tables and rows as an older release would have, then close. */
async function seedLegacy(options: DbOptions, sql: string): Promise<void> {
  const client = await openSqlClient(options);
  await client.exec(sql);
  await client.close();
}

async function columnsOf(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const table of APP_TABLES) out[table] = (await db.getDb().columnNames(table)).sort();
  return out;
}

// Release before ring accounts existed: users without profile columns, guest
// links without owner/account/start, tokens in user_tokens.
const V1_SCHEMA = `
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
  INSERT INTO settings (key, value, updated_at) VALUES ('rate_limit_guest_per_min', '9', '2024-01-01T00:00:00.000Z');
  INSERT INTO users (username, password_hash, role, created_at)
    VALUES ('old', 'h', 'user', '2024-01-01T00:00:00.000Z');
  INSERT INTO user_tokens (user_id, refresh_token, updated_at)
    VALUES (1, 'old-token', '2024-01-02T00:00:00.000Z');
  INSERT INTO guest_links (token, label, intercom_id, expires_at, created_at)
    VALUES ('legacy-tok', 'L', 'ic', '2030-01-01T00:00:00.000Z', '2024-01-03T00:00:00.000Z');
`;

// Later release: guest links have user_id, no ring_account_id/starts_at yet;
// one user has a token, one does not.
const V2_SCHEMA = `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    first_name TEXT,
    last_name TEXT,
    structure TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE user_tokens (
    user_id INTEGER PRIMARY KEY,
    refresh_token TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE guest_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token TEXT UNIQUE NOT NULL,
    user_id INTEGER,
    label TEXT,
    intercom_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    max_uses INTEGER,
    uses INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  INSERT INTO users (username, password_hash, role, first_name, created_at)
    VALUES ('with-token', 'h', 'user', 'W', '2024-01-01T00:00:00.000Z');
  INSERT INTO users (username, password_hash, role, created_at)
    VALUES ('no-token', 'h', 'admin', '2024-01-01T00:00:00.000Z');
  INSERT INTO user_tokens (user_id, refresh_token, updated_at)
    VALUES (1, 'tok-1', '2024-02-01T00:00:00.000Z');
  INSERT INTO guest_links (token, user_id, intercom_id, expires_at, created_at)
    VALUES ('g1', 1, 'ic', '2030-01-01T00:00:00.000Z', '2024-03-01T00:00:00.000Z');
  INSERT INTO guest_links (token, user_id, intercom_id, expires_at, created_at)
    VALUES ('g2', 2, 'ic', '2030-01-01T00:00:00.000Z', '2024-03-02T00:00:00.000Z');
`;

// Release with ring_accounts where a legacy token still sits in user_tokens.
const V3_SCHEMA = `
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
  CREATE TABLE ring_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    label TEXT NOT NULL,
    refresh_token TEXT,
    is_default INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  INSERT INTO users (username, password_hash, created_at) VALUES ('empty-acct', 'h', '2024-01-01T00:00:00.000Z');
  INSERT INTO users (username, password_hash, created_at) VALUES ('full-acct', 'h', '2024-01-01T00:00:00.000Z');
  INSERT INTO ring_accounts (user_id, label, refresh_token, is_default, created_at, updated_at)
    VALUES (1, 'Mine', NULL, 1, '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z');
  INSERT INTO ring_accounts (user_id, label, refresh_token, is_default, created_at, updated_at)
    VALUES (2, 'Mine', 'current', 1, '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z');
  INSERT INTO user_tokens (user_id, refresh_token, updated_at) VALUES (1, 'legacy-1', '2024-05-05T00:00:00.000Z');
  INSERT INTO user_tokens (user_id, refresh_token, updated_at) VALUES (2, 'legacy-2', '2024-05-05T00:00:00.000Z');
`;

const kinds: Array<'sqlite' | 'postgres'> = hasPg ? ['sqlite', 'postgres'] : ['sqlite'];

describe('fresh schema', () => {
  it('creates the same tables and columns on every database', async () => {
    const byKind: Record<string, Record<string, string[]>> = {};
    for (const kind of kinds) {
      await db.initDb(await emptyDb(kind, 'fresh'));
      for (const table of APP_TABLES) {
        expect(await db.getDb().tableExists(table), `${kind}.${table}`).toBe(true);
      }
      byKind[kind] = await columnsOf();
      await db.closeDb();
    }
    expect(byKind.sqlite.guest_links).toEqual(
      expect.arrayContaining(['user_id', 'ring_account_id', 'starts_at'])
    );
    if (byKind.postgres) expect(byKind.postgres).toEqual(byKind.sqlite);
  });

  it.skipIf(!hasPg)('uses SERIAL ids and foreign keys on Postgres', async () => {
    const options = (await emptyDb('postgres', 'serial')) as { client: 'postgres'; connectionString: string };
    await db.initDb(options);
    await db.closeDb();
    const serial = await schemaQuery(
      options.connectionString,
      `SELECT table_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND column_name = 'id' AND column_default LIKE 'nextval%'`
    );
    expect(serial.rows.map((r) => r.table_name).sort()).toEqual(
      [
        'device_health_history',
        'guest_link_templates',
        'guest_links',
        'login_audit',
        'push_subscriptions',
        'ring_accounts',
        'unlock_events',
        'users'
      ].sort()
    );
    const fks = await schemaQuery(
      options.connectionString,
      `SELECT tc.table_name, rc.delete_rule
       FROM information_schema.table_constraints tc
       JOIN information_schema.referential_constraints rc ON rc.constraint_name = tc.constraint_name
       WHERE tc.table_schema = current_schema() AND tc.constraint_type = 'FOREIGN KEY'`
    );
    const rules = fks.rows.map((r) => `${r.table_name}:${r.delete_rule}`);
    expect(rules).toEqual(
      expect.arrayContaining([
        'user_tokens:CASCADE',
        'ring_accounts:CASCADE',
        'guest_links:CASCADE',
        'unlock_events:CASCADE',
        'unlock_events:SET NULL',
        'guest_link_templates:CASCADE',
        'device_health_history:CASCADE',
        'push_subscriptions:CASCADE'
      ])
    );
  });
});

describe.each(kinds)('upgrading older databases on %s', (kind) => {
  it('upgrades a pre-ring-accounts database and keeps its data', async () => {
    const options = await emptyDb(kind, 'v1');
    await seedLegacy(options, V1_SCHEMA);
    await db.initDb(options);

    for (const table of APP_TABLES) expect(await db.getDb().tableExists(table)).toBe(true);
    expect(await db.getDb().columnNames('users')).toEqual(
      expect.arrayContaining(['first_name', 'last_name', 'structure', 'disabled'])
    );
    expect(await db.getDb().columnNames('guest_links')).toEqual(
      expect.arrayContaining(['user_id', 'ring_account_id', 'starts_at'])
    );

    expect(await db.getSetting('rate_limit_guest_per_min')).toBe('9');
    const user = await db.getUserByUsername('old');
    expect(user).toMatchObject({ disabled: 0, first_name: null });
    // The legacy token was moved into a new default ring account.
    const accounts = await db.listRingAccountsForUser(user!.id);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      label: 'Primary Ring Account',
      refresh_token: 'old-token',
      is_default: 1,
      updated_at: '2024-01-02T00:00:00.000Z'
    });
    expect(await db.getUserToken(user!.id)).toBe('old-token');
    // The ownerless guest link is kept, with starts_at back-filled from created_at.
    const link = await db.getGuestLinkByToken('legacy-tok');
    expect(link).toMatchObject({ startsAt: '2024-01-03T00:00:00.000Z', userId: null });

    // New rows work after the upgrade.
    const fresh = await db.createUser({ username: 'new', passwordHash: 'h' });
    expect(fresh.id).toBeGreaterThan(user!.id);
    await db.closeDb();
  });

  it('back-fills ring accounts for guest links of users with and without tokens', async () => {
    const options = await emptyDb(kind, 'v2');
    await seedLegacy(options, V2_SCHEMA);
    await db.initDb(options);

    const withToken = (await db.getUserByUsername('with-token'))!;
    const noToken = (await db.getUserByUsername('no-token'))!;
    expect(withToken.first_name).toBe('W');
    const [accountA] = await db.listRingAccountsForUser(withToken.id);
    const [accountB] = await db.listRingAccountsForUser(noToken.id);
    expect(accountA.refresh_token).toBe('tok-1');
    expect(accountB).toMatchObject({ label: 'Primary Ring Account', refresh_token: null, is_default: 1 });

    expect(await db.getGuestLinkByToken('g1')).toMatchObject({
      ringAccountId: accountA.id,
      userId: withToken.id,
      startsAt: '2024-03-01T00:00:00.000Z'
    });
    expect((await db.getGuestLinkByToken('g2'))?.ringAccountId).toBe(accountB.id);
    await db.closeDb();
  });

  it('merges legacy tokens into existing accounts without overwriting newer ones', async () => {
    const options = await emptyDb(kind, 'v3');
    await seedLegacy(options, V3_SCHEMA);
    await db.initDb(options);

    const empty = (await db.getUserByUsername('empty-acct'))!;
    const full = (await db.getUserByUsername('full-acct'))!;
    const [emptyAccount] = await db.listRingAccountsForUser(empty.id);
    const [fullAccount] = await db.listRingAccountsForUser(full.id);
    expect(emptyAccount).toMatchObject({ refresh_token: 'legacy-1', updated_at: '2024-05-05T00:00:00.000Z' });
    expect(fullAccount).toMatchObject({ refresh_token: 'current', updated_at: '2024-01-01T00:00:00.000Z' });
    await db.closeDb();
  });

  it('is idempotent: restarting does not duplicate accounts or change data', async () => {
    const options = await emptyDb(kind, 'idem');
    await seedLegacy(options, V2_SCHEMA);
    await db.initDb(options);
    const before = await db.getDb().all('SELECT * FROM ring_accounts ORDER BY id');
    const linksBefore = await db.listGuestLinks();
    await db.closeDb();

    await db.initDb(options);
    await db.closeDb();
    await db.initDb(options);
    expect(await db.getDb().all('SELECT * FROM ring_accounts ORDER BY id')).toEqual(before);
    expect(await db.listGuestLinks()).toEqual(linksBefore);
    await db.closeDb();
  });
});
