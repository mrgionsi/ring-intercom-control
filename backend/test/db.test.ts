import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmSync } from 'fs';
import os from 'os';
import path from 'path';

import * as db from '../src/db.js';
import type { DbOptions } from '../src/dbClient.js';
import { dropSchema, freshSchema, hasPg } from './helpers/pg.js';

function tempSqlitePath(name: string): string {
  return path.join(os.tmpdir(), `ring-intercom-${name}-${Date.now()}-${process.pid}.db`);
}

const HOUR = 3600_000;
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/**
 * Every exported data-access function, run against each supported database.
 * Each test creates its own users so tests do not depend on each other.
 */
function dataAccessSuite(name: string, setup: () => Promise<DbOptions>, teardown: () => Promise<void>) {
  describe(`data access on ${name}`, () => {
    let options: DbOptions;
    let seq = 0;
    const uniq = (prefix: string) => `${prefix}-${++seq}`;

    beforeAll(async () => {
      options = await setup();
      await db.initDb(options);
    });

    afterAll(async () => {
      await db.closeDb();
      await teardown();
    });

    describe('lifecycle', () => {
      it('is idempotent across restarts and keeps data', async () => {
        await db.setSetting('restart-check', 'kept');
        await db.closeDb();
        await db.initDb(options);
        expect(await db.getSetting('restart-check')).toBe('kept');
      });

      it('reports the dialect', () => {
        expect(db.getDb().dialect).toBe(name === 'SQLite' ? 'sqlite' : 'postgres');
      });

      it('throws a clear error when used before init', async () => {
        await db.closeDb();
        await expect(db.getSetting('x')).rejects.toThrow('DB not initialized');
        await db.closeDb(); // closing twice is a no-op
        await db.initDb(options);
      });
    });

    describe('settings', () => {
      it('returns null for missing keys and upserts values', async () => {
        expect(await db.getSetting('missing')).toBeNull();
        await db.setSetting('k', 'v1');
        await db.setSetting('k', 'v2');
        expect(await db.getSetting('k')).toBe('v2');
      });

      it('stores values with quotes, placeholders and unicode verbatim', async () => {
        const tricky = `it's "quoted" ? $1 :name ünïcødé 🚪 ${'x'.repeat(5000)}`;
        await db.setSetting('tricky?', tricky);
        expect(await db.getSetting('tricky?')).toBe(tricky);
      });
    });

    describe('users', () => {
      it('creates users with defaults and numeric ids', async () => {
        const user = await db.createUser({ username: uniq('u'), passwordHash: 'hash' });
        expect(user).toMatchObject({
          role: 'user',
          disabled: 0,
          first_name: null,
          last_name: null,
          structure: null
        });
        expect(user.id).toBeTypeOf('number');
        expect(user.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

        const admin = await db.createUser({
          username: uniq('a'),
          passwordHash: 'hash',
          role: 'admin',
          firstName: 'Ada',
          lastName: 'Min',
          structure: 'HQ'
        });
        expect(admin).toMatchObject({ role: 'admin', first_name: 'Ada', last_name: 'Min', structure: 'HQ' });
      });

      it('rejects duplicate usernames', async () => {
        const username = uniq('dup');
        await db.createUser({ username, passwordHash: 'hash' });
        await expect(db.createUser({ username, passwordHash: 'other' })).rejects.toThrow();
      });

      it('looks users up by id and username', async () => {
        const user = await db.createUser({ username: uniq('find'), passwordHash: 'hash' });
        expect((await db.getUserById(user.id))?.username).toBe(user.username);
        expect((await db.getUserByUsername(user.username))?.id).toBe(user.id);
        expect(await db.getUserById(999_999)).toBeNull();
        expect(await db.getUserByUsername('nobody')).toBeNull();
      });

      it('lists users newest first', async () => {
        const first = await db.createUser({ username: uniq('order'), passwordHash: 'hash' });
        await tick();
        const second = await db.createUser({ username: uniq('order'), passwordHash: 'hash' });
        const ids = (await db.listUsers()).map((u) => u.id);
        expect(ids.indexOf(second.id)).toBeLessThan(ids.indexOf(first.id));
      });

      it('updates only the given fields', async () => {
        const user = await db.createUser({ username: uniq('upd'), passwordHash: 'hash', firstName: 'Old' });
        await db.updateUser(user.id, {}); // no-op
        await db.updateUser(user.id, { lastName: 'Last', structure: null });
        let updated = await db.getUserById(user.id);
        expect(updated).toMatchObject({ first_name: 'Old', last_name: 'Last', password_hash: 'hash' });

        const newName = uniq('renamed');
        await db.updateUser(user.id, { username: newName, passwordHash: 'h2', firstName: null, disabled: 1 });
        updated = await db.getUserById(user.id);
        expect(updated).toMatchObject({ username: newName, password_hash: 'h2', first_name: null, disabled: 1 });
      });

      it('soft-deletes with deleteUser and removes with hardDeleteUser (cascading)', async () => {
        const user = await db.createUser({ username: uniq('del'), passwordHash: 'hash' });
        const account = await db.createRingAccount(user.id, 'Home');
        await db.createGuestLink({
          token: uniq('del-tok'),
          userId: user.id,
          ringAccountId: account.id,
          intercomId: 'ic',
          startsAt: iso(),
          expiresAt: iso(HOUR)
        });
        await db.createGuestLinkTemplate({ userId: user.id, name: 'T', durationHours: 1 });
        await db.recordUnlockEvent({ userId: user.id, intercomId: 'ic', source: 'user', success: true });
        await db.recordDeviceHealthSample({ userId: user.id, intercomId: 'ic' });
        await db.setLegacyUserToken(user.id, 'legacy');

        await db.deleteUser(user.id);
        expect((await db.getUserById(user.id))?.disabled).toBe(1);

        await db.hardDeleteUser(user.id);
        expect(await db.getUserById(user.id)).toBeNull();
        expect(await db.listRingAccountsForUser(user.id)).toHaveLength(0);
        expect(await db.listGuestLinksForUser(user.id)).toHaveLength(0);
        expect(await db.listGuestLinkTemplatesForUser(user.id)).toHaveLength(0);
        expect(await db.countUnlockEventsForUser(user.id)).toBe(0);
        expect(await db.listDeviceHealthHistory(user.id, 'ic')).toHaveLength(0);
        expect(await db.getUserToken(user.id)).toBeNull();
      });

      it('creates or promotes the admin user', async () => {
        const fresh = uniq('admin-new');
        const created = await db.createAdminUserIfMissing(fresh);
        expect(created).toMatchObject({ username: fresh, role: 'admin', password_hash: 'ADMIN_EXTERNAL_AUTH' });
        expect((await db.createAdminUserIfMissing(fresh)).id).toBe(created.id);

        const existing = await db.createUser({ username: uniq('promote'), passwordHash: 'hash' });
        const promoted = await db.createAdminUserIfMissing(existing.username);
        expect(promoted).toMatchObject({ id: existing.id, role: 'admin' });
        expect((await db.getUserById(existing.id))?.role).toBe('admin');
      });
    });

    describe('ring accounts and tokens', () => {
      it('makes the first account the default', async () => {
        const user = await db.createUser({ username: uniq('ra'), passwordHash: 'hash' });
        const first = await db.createRingAccount(user.id, 'Home');
        const second = await db.createRingAccount(user.id, 'Office');
        expect(first).toMatchObject({ is_default: 1, disabled: 0, refresh_token: null, label: 'Home' });
        expect(second.is_default).toBe(0);
        expect((await db.listRingAccountsForUser(user.id)).map((a) => a.id)).toEqual([first.id, second.id]);
      });

      it('rejects invalid user ids', async () => {
        await expect(db.createRingAccount(0, 'x')).rejects.toThrow('Invalid userId');
        await expect(db.createRingAccount(Number.NaN, 'x')).rejects.toThrow('Invalid userId');
      });

      it('rejects accounts for unknown users (foreign key)', async () => {
        await expect(db.createRingAccount(999_999, 'x')).rejects.toThrow();
      });

      it('scopes getRingAccountByIdForUser to the owner and enabled accounts', async () => {
        const owner = await db.createUser({ username: uniq('own'), passwordHash: 'hash' });
        const other = await db.createUser({ username: uniq('oth'), passwordHash: 'hash' });
        const account = await db.createRingAccount(owner.id, 'Home');
        expect((await db.getRingAccountByIdForUser(owner.id, account.id))?.id).toBe(account.id);
        expect(await db.getRingAccountByIdForUser(other.id, account.id)).toBeNull();
        await db.disableRingAccount(owner.id, account.id);
        expect(await db.getRingAccountByIdForUser(owner.id, account.id)).toBeNull();
      });

      it('switches the default account in a transaction', async () => {
        const user = await db.createUser({ username: uniq('def'), passwordHash: 'hash' });
        const a = await db.createRingAccount(user.id, 'A');
        const b = await db.createRingAccount(user.id, 'B');
        await db.setRingAccountDefault(user.id, b.id);
        const accounts = await db.listRingAccountsForUser(user.id);
        expect(accounts.find((x) => x.id === a.id)?.is_default).toBe(0);
        expect(accounts.find((x) => x.id === b.id)?.is_default).toBe(1);
        expect((await db.getDefaultRingAccountForUser(user.id))?.id).toBe(b.id);
      });

      it('renames accounts but not disabled ones', async () => {
        const user = await db.createUser({ username: uniq('lbl'), passwordHash: 'hash' });
        const account = await db.createRingAccount(user.id, 'Old');
        await db.updateRingAccountLabel(user.id, account.id, 'New ?');
        expect((await db.getRingAccountByIdForUser(user.id, account.id))?.label).toBe('New ?');
        await db.disableRingAccount(user.id, account.id);
        await db.updateRingAccountLabel(user.id, account.id, 'Ignored');
        const row = await db
          .getDb()
          .get<{ label: string }>('SELECT label FROM ring_accounts WHERE id = ?', account.id);
        expect(row?.label).toBe('New ?');
      });

      it('moves the default when the default account is disabled', async () => {
        const user = await db.createUser({ username: uniq('dis'), passwordHash: 'hash' });
        const a = await db.createRingAccount(user.id, 'A');
        const b = await db.createRingAccount(user.id, 'B');
        await db.disableRingAccount(user.id, a.id);
        expect((await db.getDefaultRingAccountForUser(user.id))?.id).toBe(b.id);
        expect((await db.getRingAccountByIdForUser(user.id, b.id))?.is_default).toBe(1);
        await db.disableRingAccount(user.id, b.id);
        expect(await db.getDefaultRingAccountForUser(user.id)).toBeNull();
      });

      it('deletes accounts permanently, cascading guest links and moving the default', async () => {
        const user = await db.createUser({ username: uniq('perm'), passwordHash: 'hash' });
        const a = await db.createRingAccount(user.id, 'A');
        const b = await db.createRingAccount(user.id, 'B');
        const link = await db.createGuestLink({
          token: uniq('perm-tok'),
          userId: user.id,
          ringAccountId: a.id,
          intercomId: 'ic',
          startsAt: iso(),
          expiresAt: iso(HOUR)
        });
        await db.recordUnlockEvent({
          userId: user.id,
          intercomId: 'ic',
          source: 'guest',
          guestLinkId: link.id,
          success: true
        });

        await db.deleteRingAccountPermanently(user.id, a.id);
        expect(await db.getGuestLinkByToken(link.token)).toBeNull();
        expect((await db.getDefaultRingAccountForUser(user.id))?.id).toBe(b.id);
        // The unlock event survives with its guest link reference cleared (ON DELETE SET NULL).
        const [event] = await db.listUnlockEventsForUser(user.id);
        expect(event.guest_link_id).toBeNull();

        // Unknown or foreign accounts are ignored.
        await db.deleteRingAccountPermanently(user.id, 999_999);
        const other = await db.createUser({ username: uniq('perm-o'), passwordHash: 'hash' });
        await db.deleteRingAccountPermanently(other.id, b.id);
        expect(await db.getRingAccountByIdForUser(user.id, b.id)).not.toBeNull();

        // Deleting a non-default account keeps the default.
        const c = await db.createRingAccount(user.id, 'C');
        await db.deleteRingAccountPermanently(user.id, c.id);
        expect((await db.getDefaultRingAccountForUser(user.id))?.id).toBe(b.id);
      });

      it('stores tokens per account and reads the default one', async () => {
        const user = await db.createUser({ username: uniq('tok'), passwordHash: 'hash' });
        expect(await db.getUserToken(user.id)).toBeNull();
        expect(await db.getUserTokenStatus(user.id)).toEqual({ configured: false, updatedAt: null });

        const a = await db.createRingAccount(user.id, 'A');
        const b = await db.createRingAccount(user.id, 'B');
        await db.setRingAccountToken(user.id, b.id, 'token-b');
        expect(await db.getRingAccountToken(user.id, b.id)).toBe('token-b');
        expect(await db.getRingAccountToken(user.id, a.id)).toBeNull();
        // Only B has a token, so it is used even though A is the default.
        expect(await db.getUserToken(user.id)).toBe('token-b');
        const status = await db.getUserTokenStatus(user.id);
        expect(status.configured).toBe(true);
        expect(status.updatedAt).toMatch(/^\d{4}-/);

        await db.setRingAccountToken(user.id, a.id, 'token-a');
        expect(await db.getUserToken(user.id)).toBe('token-a');

        // Disabled accounts neither accept nor provide tokens.
        await db.disableRingAccount(user.id, a.id);
        await db.setRingAccountToken(user.id, a.id, 'ignored');
        expect(await db.getRingAccountToken(user.id, a.id)).toBeNull();
        expect(await db.getUserToken(user.id)).toBe('token-b');
      });

      it('setUserToken creates a primary account when there is none', async () => {
        const user = await db.createUser({ username: uniq('sut'), passwordHash: 'hash' });
        await db.setUserToken(user.id, 'first');
        const accounts = await db.listRingAccountsForUser(user.id);
        expect(accounts).toHaveLength(1);
        expect(accounts[0]).toMatchObject({ label: 'Primary Ring Account', is_default: 1, refresh_token: 'first' });

        await db.setUserToken(user.id, 'second');
        expect(await db.listRingAccountsForUser(user.id)).toHaveLength(1);
        expect(await db.getUserToken(user.id)).toBe('second');
      });

      it('falls back to the legacy user_tokens table and upserts it', async () => {
        const user = await db.createUser({ username: uniq('leg'), passwordHash: 'hash' });
        await db.setLegacyUserToken(user.id, 'legacy-1');
        await db.setLegacyUserToken(user.id, 'legacy-2');
        expect(await db.getUserToken(user.id)).toBe('legacy-2');
        expect((await db.getUserTokenStatus(user.id)).configured).toBe(true);
      });

      it('lists users with the token of their default enabled account', async () => {
        const user = await db.createUser({ username: uniq('lwt'), passwordHash: 'hash', firstName: 'F' });
        const none = await db.createUser({ username: uniq('lwt-none'), passwordHash: 'hash' });
        const account = await db.createRingAccount(user.id, 'A');
        await db.setRingAccountToken(user.id, account.id, 'enc');
        const rows = await db.listUsersWithTokens();
        expect(rows.find((r) => r.id === user.id)).toMatchObject({ first_name: 'F', refresh_token: 'enc' });
        expect(rows.find((r) => r.id === none.id)?.refresh_token).toBeNull();
      });
    });

    describe('guest links', () => {
      async function setupLink(overrides: Partial<Parameters<typeof db.createGuestLink>[0]> = {}) {
        const user = await db.createUser({ username: uniq('gl'), passwordHash: 'hash' });
        const account = await db.createRingAccount(user.id, 'Home');
        const link = await db.createGuestLink({
          token: uniq('tok'),
          userId: user.id,
          ringAccountId: account.id,
          label: 'Courier',
          intercomId: 'ic-1',
          startsAt: iso(),
          expiresAt: iso(HOUR),
          maxUses: 2,
          ...overrides
        });
        return { user, account, link };
      }

      it('returns exactly the camelCase fields with correct types', async () => {
        const { user, account, link } = await setupLink();
        expect(link).toMatchObject({
          userId: user.id,
          ringAccountId: account.id,
          label: 'Courier',
          intercomId: 'ic-1',
          maxUses: 2,
          uses: 0,
          disabled: 0
        });
        expect(Object.keys(link).sort()).toEqual(
          [
            'createdAt',
            'disabled',
            'expiresAt',
            'id',
            'intercomId',
            'label',
            'maxUses',
            'ringAccountId',
            'startsAt',
            'token',
            'uses',
            'userId'
          ].sort()
        );
      });

      it('stores optional fields as null', async () => {
        const { link } = await setupLink({ label: undefined, maxUses: undefined });
        expect(link.label).toBeNull();
        expect(link.maxUses).toBeNull();
      });

      it('rejects duplicate tokens', async () => {
        const { user, account, link } = await setupLink();
        await expect(
          db.createGuestLink({
            token: link.token,
            userId: user.id,
            ringAccountId: account.id,
            intercomId: 'ic',
            startsAt: iso(),
            expiresAt: iso(HOUR)
          })
        ).rejects.toThrow();
      });

      it('lists links overall and per user, newest first', async () => {
        const { user, account, link: first } = await setupLink();
        await tick();
        const second = await db.createGuestLink({
          token: uniq('tok'),
          userId: user.id,
          ringAccountId: account.id,
          intercomId: 'ic',
          startsAt: iso(),
          expiresAt: iso(HOUR)
        });
        expect((await db.listGuestLinksForUser(user.id)).map((l) => l.id)).toEqual([second.id, first.id]);
        const all = (await db.listGuestLinks()).map((l) => l.id);
        expect(all).toEqual(expect.arrayContaining([first.id, second.id]));
        expect(all.indexOf(second.id)).toBeLessThan(all.indexOf(first.id));
      });

      it('scopes lookups and updates to the owner', async () => {
        const { user, link } = await setupLink();
        const other = await db.createUser({ username: uniq('gl-o'), passwordHash: 'hash' });
        expect((await db.getGuestLinkByIdForUser(link.id, user.id))?.id).toBe(link.id);
        expect(await db.getGuestLinkByIdForUser(link.id, other.id)).toBeNull();
        expect(await db.getGuestLinkByToken('no-such-token')).toBeNull();

        expect(await db.updateGuestLinkExpiresAt(link.id, other.id, iso(2 * HOUR))).toBeNull();
        await db.disableGuestLink(link.id, other.id);
        expect((await db.getGuestLinkByToken(link.token))?.disabled).toBe(0);

        const newExpiry = iso(3 * HOUR);
        expect((await db.updateGuestLinkExpiresAt(link.id, user.id, newExpiry))?.expiresAt).toBe(newExpiry);
        await db.disableGuestLink(link.id, user.id);
        expect((await db.getGuestLinkByToken(link.token))?.disabled).toBe(1);
      });

      it('counts uses', async () => {
        const { link } = await setupLink();
        await db.incrementGuestLinkUses(link.id);
        await db.incrementGuestLinkUses(link.id);
        expect((await db.getGuestLinkByToken(link.token))?.uses).toBe(2);
      });

      it('detects active links by label', async () => {
        const now = iso();
        const { user, account, link } = await setupLink();
        expect(await db.hasActiveGuestLinkWithLabel(user.id, 'Courier', now)).toBe(true);
        expect(await db.hasActiveGuestLinkWithLabel(user.id, 'Courier', now, account.id)).toBe(true);
        expect(await db.hasActiveGuestLinkWithLabel(user.id, 'Courier', now, account.id + 1000)).toBe(false);
        expect(await db.hasActiveGuestLinkWithLabel(user.id, 'Other', now)).toBe(false);
        // Not active once expired...
        expect(await db.hasActiveGuestLinkWithLabel(user.id, 'Courier', iso(2 * HOUR))).toBe(false);
        // ...used up...
        await db.incrementGuestLinkUses(link.id);
        await db.incrementGuestLinkUses(link.id);
        expect(await db.hasActiveGuestLinkWithLabel(user.id, 'Courier', now)).toBe(false);
        // ...or disabled.
        const { user: u2, link: l2 } = await setupLink({ maxUses: null });
        expect(await db.hasActiveGuestLinkWithLabel(u2.id, 'Courier', now)).toBe(true);
        await db.disableGuestLink(l2.id, u2.id);
        expect(await db.hasActiveGuestLinkWithLabel(u2.id, 'Courier', now)).toBe(false);
      });
    });

    describe('unlock events', () => {
      it('records events with booleans stored as 0/1', async () => {
        const user = await db.createUser({ username: uniq('ue'), passwordHash: 'hash' });
        await db.recordUnlockEvent({ userId: user.id, intercomId: 'ic', source: 'user', success: true });
        await tick();
        await db.recordUnlockEvent({
          userId: user.id,
          intercomId: 'ic',
          source: 'user',
          success: false,
          errorMessage: 'boom'
        });
        const [latest, older] = await db.listUnlockEventsForUser(user.id);
        expect(latest).toMatchObject({ success: 0, error_message: 'boom', guest_link_id: null, source: 'user' });
        expect(older).toMatchObject({ success: 1, error_message: null });
      });

      it('pages and counts per user and overall', async () => {
        const user = await db.createUser({ username: uniq('page'), passwordHash: 'hash' });
        for (let i = 0; i < 3; i += 1) {
          await db.recordUnlockEvent({ userId: user.id, intercomId: `ic-${i}`, source: 'user', success: true });
          await tick(2);
        }
        expect(await db.countUnlockEventsForUser(user.id)).toBe(3);
        const page = await db.listUnlockEventsForUser(user.id, 2, 1);
        expect(page.map((e) => e.intercom_id)).toEqual(['ic-1', 'ic-0']);

        const total = await db.countUnlockEventsAll();
        expect(total).toBeTypeOf('number');
        expect(total).toBeGreaterThanOrEqual(3);
        const [newest] = await db.listUnlockEventsAll(1, 0);
        expect(newest.intercom_id).toBe('ic-2');
        expect(await db.listUnlockEventsAll(10, total)).toHaveLength(0);
      });

      it('keeps only the newest UNLOCK_EVENTS_MAX events', async () => {
        const user = await db.createUser({ username: uniq('trim'), passwordHash: 'hash' });
        await db.getDb().run('DELETE FROM unlock_events');
        // Default UNLOCK_EVENTS_MAX is 10000: pre-fill that many old events in one statement.
        await db.getDb().run(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
           INSERT INTO unlock_events (user_id, intercom_id, source, success, created_at)
           SELECT ?, 'old', 'user', 1, '2000-01-01T00:00:00.000Z' FROM n`,
          user.id
        );
        await db.recordUnlockEvent({ userId: user.id, intercomId: 'new', source: 'user', success: true });
        expect(await db.countUnlockEventsAll()).toBe(10000);
        expect((await db.listUnlockEventsForUser(user.id, 1))[0].intercom_id).toBe('new');
        await db.getDb().run('DELETE FROM unlock_events WHERE user_id = ?', user.id);
      }, 60_000);
    });

    describe('login attempts and audit', () => {
      it('upserts failures and clears them', async () => {
        const username = uniq('la');
        expect(await db.getLoginAttempt(username)).toBeNull();
        await db.recordLoginFailure(username, 1, null);
        await db.recordLoginFailure(username, 5, '2030-01-01T00:00:00.000Z');
        expect(await db.getLoginAttempt(username)).toMatchObject({
          failed_count: 5,
          locked_until: '2030-01-01T00:00:00.000Z'
        });
        await db.clearLoginFailures(username);
        expect(await db.getLoginAttempt(username)).toMatchObject({
          failed_count: 0,
          locked_until: null,
          last_failed_at: null
        });
      });

      it('lists attempts newest first with cleared ones (NULL) last on both databases', async () => {
        const older = uniq('la-old');
        const newer = uniq('la-new');
        const cleared = uniq('la-clr');
        await db.recordLoginFailure(cleared, 1, null);
        await db.clearLoginFailures(cleared);
        await db.recordLoginFailure(older, 1, null);
        await tick();
        await db.recordLoginFailure(newer, 1, null);
        const attempts = await db.listLoginAttempts();
        const names = attempts.map((a) => a.username);
        expect(names.indexOf(newer)).toBeLessThan(names.indexOf(older));
        expect(names.indexOf(older)).toBeLessThan(names.indexOf(cleared));
        const firstNull = attempts.findIndex((a) => a.last_failed_at === null);
        const lastNonNull = attempts.map((a) => a.last_failed_at !== null).lastIndexOf(true);
        expect(firstNull).toBeGreaterThan(lastNonNull);
      });

      it('records the audit trail newest first, with a limit', async () => {
        const username = uniq('aud');
        await db.recordLoginAudit({ username, success: false });
        await tick();
        await db.recordLoginAudit({ username, success: true, ip: '10.0.0.1', userAgent: 'vitest' });
        const [latest] = await db.listLoginAudit(1);
        expect(latest).toMatchObject({ username, success: 1, ip: '10.0.0.1', user_agent: 'vitest' });
        const rows = (await db.listLoginAudit(200)).filter((r) => r.username === username);
        expect(rows.map((r) => r.success)).toEqual([1, 0]);
        expect(rows[1]).toMatchObject({ ip: null, user_agent: null });
      });
    });

    describe('guest link templates', () => {
      it('creates, lists and deletes templates for their owner only', async () => {
        const user = await db.createUser({ username: uniq('tpl'), passwordHash: 'hash' });
        const other = await db.createUser({ username: uniq('tpl-o'), passwordHash: 'hash' });
        const day = await db.createGuestLinkTemplate({ userId: user.id, name: 'Day', durationHours: 24 });
        expect(day).toMatchObject({ name: 'Day', duration_hours: 24, max_uses: null, user_id: user.id });
        await tick();
        const week = await db.createGuestLinkTemplate({ userId: user.id, name: 'Week', durationHours: 168, maxUses: 3 });
        expect(week.max_uses).toBe(3);
        expect((await db.listGuestLinkTemplatesForUser(user.id)).map((t) => t.name)).toEqual(['Week', 'Day']);

        await db.deleteGuestLinkTemplate(day.id, other.id);
        expect(await db.listGuestLinkTemplatesForUser(user.id)).toHaveLength(2);
        await db.deleteGuestLinkTemplate(day.id, user.id);
        expect((await db.listGuestLinkTemplatesForUser(user.id)).map((t) => t.name)).toEqual(['Week']);
      });
    });

    describe('device health history', () => {
      it('returns the latest sample and a limited history per intercom', async () => {
        const user = await db.createUser({ username: uniq('dh'), passwordHash: 'hash' });
        expect(await db.getLastDeviceHealthSample(user.id, 'ic')).toBeNull();
        for (const battery of [10, 20, 30]) {
          await db.recordDeviceHealthSample({
            userId: user.id,
            intercomId: 'ic',
            batteryPercent: battery,
            rssi: -50,
            otaStatus: 'ok'
          });
          await tick(2);
        }
        await db.recordDeviceHealthSample({ userId: user.id, intercomId: 'other' });
        expect(await db.getLastDeviceHealthSample(user.id, 'ic')).toMatchObject({
          battery_percent: 30,
          rssi: -50,
          ota_status: 'ok'
        });
        expect((await db.listDeviceHealthHistory(user.id, 'ic', 2)).map((s) => s.battery_percent)).toEqual([30, 20]);
        expect(await db.listDeviceHealthHistory(user.id, 'ic')).toHaveLength(3);
        expect(await db.getLastDeviceHealthSample(user.id, 'other')).toMatchObject({
          battery_percent: null,
          rssi: null,
          ota_status: null
        });
      });
    });
  });
}

const sqlitePath = tempSqlitePath('suite');
dataAccessSuite(
  'SQLite',
  async () => {
    rmSync(sqlitePath, { force: true });
    return { client: 'sqlite', filename: sqlitePath };
  },
  async () => rmSync(sqlitePath, { force: true })
);

if (hasPg) {
  let url = '';
  dataAccessSuite(
    'Postgres',
    async () => {
      url = await freshSchema('dal');
      return { client: 'postgres', connectionString: url };
    },
    async () => dropSchema(url)
  );
} else {
  describe.skip('data access on Postgres (set TEST_DATABASE_URL to run)', () => {
    it('skipped', () => {});
  });
}
