/**
 * The whole app on Postgres: startup, login and sessions stored in Postgres
 * through connect-pg-simple. Skipped without TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import bcrypt from 'bcryptjs';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

import { dropSchema, freshSchema, hasPg, schemaQuery } from './helpers/pg.js';

const ADMIN_PASSWORD = 'pg-test-admin-password';

class Browser {
  private cookies = new Map<string, string>();

  constructor(private base: () => string) {}

  async request(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.cookies.size) {
      headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    const csrf = this.cookies.get('csrf_token');
    if (csrf) headers['x-csrf-token'] = csrf;
    const res = await fetch(this.base() + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    for (const cookie of res.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const i = pair.indexOf('=');
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }

  async login(username: string, password: string) {
    await this.request('GET', '/api/auth/csrf');
    return this.request('POST', '/api/auth/login', { username, password });
  }

  cookie(name: string) {
    return this.cookies.get(name);
  }

  copyCookiesFrom(other: Browser) {
    this.cookies = new Map(other.cookies);
  }
}

describe.skipIf(!hasPg)('app on Postgres', () => {
  let url = '';
  let server: Server;
  let createApp: () => Promise<import('express').Express>;
  let closeDb: () => Promise<void>;
  const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function sessionCount(): Promise<number> {
    const result = await schemaQuery(url, 'SELECT COUNT(*)::int AS n FROM session');
    return result.rows[0].n;
  }

  beforeAll(async () => {
    url = await freshSchema('app');
    // Must be set before config.ts is first imported in this test file.
    process.env.DB_CLIENT = 'postgres';
    process.env.DATABASE_URL = url;
    process.env.ADMIN_USERNAME = 'admin';
    process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync(ADMIN_PASSWORD, 4);
    ({ createApp } = await import('../src/app.js'));
    ({ closeDb } = await import('../src/db.js'));
    const app = await createApp();
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    await closeDb?.();
    if (url) await dropSchema(url);
    delete process.env.DB_CLIENT;
    delete process.env.DATABASE_URL;
  });

  it('starts on Postgres with the schema in place', async () => {
    const health = await new Browser(base).request('GET', '/api/health');
    expect(health.status).toBe(200);
    const tables = await schemaQuery(
      url,
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()"
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual(
      expect.arrayContaining(['users', 'ring_accounts', 'guest_links', 'settings'])
    );
  });

  it('does not create a session for anonymous requests', async () => {
    const browser = new Browser(base);
    expect((await browser.request('GET', '/api/auth/me')).status).toBe(401);
    // The session table is created on first use by connect-pg-simple.
    const exists = await schemaQuery(url, "SELECT to_regclass('session') AS t");
    if (exists.rows[0].t) expect(await sessionCount()).toBe(0);
  });

  it('rejects wrong passwords and records the attempt in Postgres', async () => {
    const browser = new Browser(base);
    const res = await browser.login('admin', 'wrong');
    expect(res.status).toBe(401);
    const audit = await schemaQuery(url, "SELECT success FROM login_audit WHERE username = 'admin'");
    expect(audit.rows.map((r) => r.success)).toContain(0);
    const attempts = await schemaQuery(url, "SELECT failed_count FROM login_attempts WHERE username = 'admin'");
    expect(attempts.rows[0].failed_count).toBeGreaterThanOrEqual(1);
  });

  it('logs in, stores the session in Postgres and logs out', async () => {
    const browser = new Browser(base);
    const login = await browser.login('admin', ADMIN_PASSWORD);
    expect(login.status).toBe(200);
    expect(browser.cookie('connect.sid')).toBeDefined();

    const me = await browser.request('GET', '/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({ username: 'admin', role: 'admin' });

    const sessions = await schemaQuery(url, 'SELECT sess, expire FROM session');
    expect(sessions.rows).toHaveLength(1);
    expect(JSON.stringify(sessions.rows[0].sess)).toContain('admin');
    expect(new Date(sessions.rows[0].expire).getTime()).toBeGreaterThan(Date.now());

    // The admin row was created in Postgres on first login.
    const admin = await schemaQuery(url, "SELECT role FROM users WHERE username = 'admin'");
    expect(admin.rows[0].role).toBe('admin');

    const logout = await browser.request('POST', '/api/auth/logout');
    expect(logout.status).toBe(200);
    expect(await sessionCount()).toBe(0);
    expect((await browser.request('GET', '/api/auth/me')).status).toBe(401);
  });

  it('keeps sessions across app instances (stored in the database, not memory)', async () => {
    const browser = new Browser(base);
    expect((await browser.login('admin', ADMIN_PASSWORD)).status).toBe(200);

    // A second app instance with its own session store sees the same session.
    const second = (await createApp()).listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => second.once('listening', () => resolve()));
    try {
      const port = (second.address() as AddressInfo).port;
      const other = new Browser(() => `http://127.0.0.1:${port}`);
      other.copyCookiesFrom(browser);
      const me = await other.request('GET', '/api/auth/me');
      expect(me.status).toBe(200);
      expect(me.json).toMatchObject({ username: 'admin' });
    } finally {
      await new Promise<void>((resolve) => second.close(() => resolve()));
    }
  });

  it('creates users through the API and lets them log in', async () => {
    const admin = new Browser(base);
    await admin.login('admin', ADMIN_PASSWORD);
    const created = await admin.request('POST', '/api/admin/users', {
      username: 'pg-user',
      password: 'pg-user-password',
      firstName: 'Pg'
    });
    expect(created.status).toBeLessThan(300);
    const list = await admin.request('GET', '/api/admin/users');
    const users = Array.isArray(list.json) ? list.json : list.json.users;
    expect(users.map((u: { username: string }) => u.username)).toContain('pg-user');

    const user = new Browser(base);
    expect((await user.login('pg-user', 'pg-user-password')).status).toBe(200);
    expect((await user.request('GET', '/api/auth/me')).json).toMatchObject({ username: 'pg-user', role: 'user' });
  });

  it('persists admin settings in Postgres', async () => {
    const admin = new Browser(base);
    await admin.login('admin', ADMIN_PASSWORD);
    const res = await admin.request('POST', '/api/admin/limits', { guestPerMinute: 11, authPerMinute: 111 });
    expect(res.status).toBe(200);
    const rows = await schemaQuery(url, "SELECT key, value FROM settings WHERE key LIKE 'rate_limit_%' ORDER BY key");
    expect(rows.rows).toEqual([
      { key: 'rate_limit_auth_per_min', value: '111' },
      { key: 'rate_limit_guest_per_min', value: '11' }
    ]);
  });
});
