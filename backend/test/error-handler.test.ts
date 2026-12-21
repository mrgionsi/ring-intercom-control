/** Unhandled errors: logged, answered with JSON, and never fatal. */
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { rmSync } from 'fs';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';

const dbFile = path.join(os.tmpdir(), `ring-intercom-errors-${Date.now()}-${process.pid}.db`);
let server: Server;
let base = '';
let db: typeof import('../src/db.js');
let logger: typeof import('../src/logger.js')['logger'];
let headers: Record<string, string>;

beforeAll(async () => {
  process.env.DB_PATH = dbFile;
  process.env.SESSION_DB_FILE = `${path.basename(dbFile)}-session`;
  db = await import('../src/db.js');
  ({ logger } = await import('../src/logger.js'));
  const { createApp } = await import('../src/app.js');
  server = (await createApp()).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const csrf = await fetch(`${base}/api/auth/csrf`);
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };
  headers = {
    'content-type': 'application/json',
    'x-csrf-token': csrfToken,
    cookie: `csrf_token=${csrfToken}`
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.closeDb();
  rmSync(dbFile, { force: true });
  rmSync(`${dbFile}-session`, { force: true });
});

/** Make every query fail like a lost database would. */
function breakDatabase() {
  vi.spyOn(db.getDb(), 'get').mockRejectedValue(new Error('db-secret-detail'));
}

it('logs a failing login route and answers 500 without details', async () => {
  breakDatabase();
  const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ username: 'admin', password: 'pw-secret' })
  });
  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({ error: 'Internal Server Error' });
  expect(log).toHaveBeenCalledTimes(1);
  expect(log.mock.calls[0][0]).toMatch(/^POST \/api\/auth\/login failed: Error: db-secret-detail\n\s+at /);
  expect(log.mock.calls[0][0]).not.toContain('pw-secret');
});

it('keeps guest link tokens out of the log', async () => {
  breakDatabase();
  const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
  const res = await fetch(`${base}/api/guest/guest-secret/unlock?x=query-secret`, { method: 'POST' });
  expect(res.status).toBe(500);
  expect(log.mock.calls[0][0]).toContain('POST /api/guest/<token>/unlock failed');
  expect(log.mock.calls[0][0]).not.toMatch(/guest-secret|query-secret/);
});

it('answers malformed JSON with 400 and does not log the body', async () => {
  const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
  const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
  const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers, body: 'pw-secret{' });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: 'Bad Request' });
  expect(error).not.toHaveBeenCalled();
  expect(debug.mock.calls.flat().join('\n')).toContain('rejected with 400: entity.parse.failed');
  expect(debug.mock.calls.flat().join('\n')).not.toContain('pw-secret');
});

it('reports health from the database', async () => {
  expect((await fetch(`${base}/api/health`)).status).toBe(200);
  breakDatabase();
  vi.spyOn(logger, 'error').mockImplementation(() => {});
  const res = await fetch(`${base}/api/health`);
  expect(res.status).toBe(503);
  expect(await res.json()).toEqual({ ok: false, error: 'Database unavailable' });
});

it('reports unhealthy when the database hangs', async () => {
  vi.spyOn(db.getDb(), 'get').mockReturnValue(new Promise(() => {}));
  vi.spyOn(logger, 'error').mockImplementation(() => {});
  expect((await fetch(`${base}/api/health`)).status).toBe(503);
});
