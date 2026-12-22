/**
 * Doorbell rings from (fake) Ring clients to (fake) push services, through the
 * real database, listener and HTTP layers.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import { rmSync } from 'fs';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { ReplaySubject, Subject } from 'rxjs';

const mocks = vi.hoisted(() => ({
  apis: [] as any[],
  failLocations: false,
  send: vi.fn()
}));

vi.mock('web-push', async (original) => ({
  ...(await original<typeof import('web-push')>()),
  sendNotification: mocks.send
}));

vi.mock('ring-client-api', () => ({
  RingApi: class {
    onRefreshTokenUpdated = new ReplaySubject<{ newRefreshToken: string }>(1);
    intercom = { id: 77, name: 'Front door', onDing: new Subject<void>() };
    restClient = { close: vi.fn() };
    disconnect = vi.fn();
    constructor(public options: { refreshToken: string }) {
      mocks.apis.push(this);
    }
    async getLocations() {
      if (mocks.failLocations) throw new Error('Ring is down');
      return [{ id: 'l1', name: 'Home', intercoms: [this.intercom], cameras: [] }];
    }
  }
}));

const dbFile = path.join(os.tmpdir(), `ring-intercom-ding-${Date.now()}-${process.pid}.db`);
const PASSWORD = 'ding-password';
const b64 = (bytes: number) => Buffer.alloc(bytes, 4).toString('base64url');
const subscription = (id: string) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/${id}`,
  keys: { p256dh: b64(65), auth: b64(16) }
});

let db: typeof import('../src/db.js');
let ring: typeof import('../src/ring.js');
let ding: typeof import('../src/dingNotifications.js');
let push: typeof import('../src/pushNotifications.js');
let crypto: typeof import('../src/crypto.js');
let server: Server;
let seq = 0;

beforeAll(async () => {
  process.env.DB_PATH = dbFile;
  process.env.SESSION_DB_FILE = `${path.basename(dbFile)}-session`;
  db = await import('../src/db.js');
  ring = await import('../src/ring.js');
  ding = await import('../src/dingNotifications.js');
  push = await import('../src/pushNotifications.js');
  crypto = await import('../src/crypto.js');
  const { createApp } = await import('../src/app.js');
  server = (await createApp()).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  ding.startDingNotifications();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.closeDb();
  rmSync(dbFile, { force: true });
  rmSync(`${dbFile}-session`, { force: true });
});

beforeEach(() => {
  mocks.apis.length = 0;
  mocks.failLocations = false;
  mocks.send.mockReset().mockResolvedValue({ statusCode: 201 });
});

async function newUser(options: { subscribed?: boolean; language?: string } = {}) {
  const n = ++seq;
  const user = await db.createUser({
    username: `ding-${n}`,
    passwordHash: bcrypt.hashSync(PASSWORD, 4)
  });
  const account = await db.createRingAccount(user.id, 'Home');
  await ring.setRingAccountRefreshToken(user.id, account.id, `token-${n}`);
  const sub = subscription(`user-${n}`);
  if (options.subscribed !== false) {
    await db.savePushSubscription({
      userId: user.id,
      endpoint: sub.endpoint,
      ...sub.keys,
      language: options.language ?? 'en'
    });
  }
  return { user, account, sub };
}

const payloads = () => mocks.send.mock.calls.map((call) => JSON.parse(call[1]));

describe('doorbell rings', () => {
  it('notifies the owner in their language', async () => {
    const { user, sub } = await newUser({ language: 'it' });
    await ding.syncDingListeners(user.id);
    mocks.apis[0].intercom.onDing.next();
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
    expect(mocks.send.mock.calls[0][0].endpoint).toBe(sub.endpoint);
    expect(payloads()[0]).toEqual({
      title: 'Front door',
      body: 'Qualcuno ha suonato al citofono',
      tag: 'ding-77'
    });
    expect(mocks.send.mock.calls[0][2]).toMatchObject({ TTL: 60, urgency: 'high' });
  });

  it('does not listen for users without notifications', async () => {
    const { user } = await newUser({ subscribed: false });
    await ding.syncDingListeners(user.id);
    expect(mocks.apis).toHaveLength(0);
  });

  it('watches an account once however often it syncs, and drops duplicate rings', async () => {
    const { user } = await newUser();
    await Promise.all([ding.syncDingListeners(user.id), ding.syncDingListeners(user.id)]);
    await ding.syncDingListeners(user.id);
    expect(mocks.apis).toHaveLength(1);
    expect(mocks.apis[0].intercom.onDing.observers).toHaveLength(1);
    mocks.apis[0].intercom.onDing.next();
    mocks.apis[0].intercom.onDing.next();
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('keeps listening when Ring rotates the token, and saves the new token', async () => {
    const { user, account } = await newUser();
    await ding.syncDingListeners(user.id);
    mocks.apis[0].onRefreshTokenUpdated.next({ newRefreshToken: 'rotated' });
    await vi.waitFor(async () =>
      expect(crypto.decrypt((await db.getRingAccountToken(user.id, account.id))!)).toBe('rotated')
    );
    await ding.syncDingListeners(user.id);
    expect(mocks.apis).toHaveLength(1);
    expect(mocks.apis[0].disconnect).not.toHaveBeenCalled();
    mocks.apis[0].intercom.onDing.next();
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
  });

  it('replaces the client when the user saves another token', async () => {
    const { user, account } = await newUser();
    await ding.syncDingListeners(user.id);
    await ring.setRingAccountRefreshToken(user.id, account.id, 'by-user');
    const [old] = mocks.apis;
    expect(old.disconnect).toHaveBeenCalled();
    expect(old.restClient.close).toHaveBeenCalled();
    // A late rotation from the old client must not overwrite the new token.
    old.onRefreshTokenUpdated.next({ newRefreshToken: 'stale' });
    await ding.syncDingListeners(user.id);
    expect(mocks.apis).toHaveLength(2);
    expect(mocks.apis[1].options.refreshToken).toBe('by-user');
    expect(crypto.decrypt((await db.getRingAccountToken(user.id, account.id))!)).toBe('by-user');
  });

  it('retries on the next sync when Ring was unreachable', async () => {
    const { user } = await newUser();
    mocks.failLocations = true;
    await ding.syncDingListeners(user.id);
    mocks.failLocations = false;
    await ding.syncDingListeners(user.id);
    mocks.apis[0].intercom.onDing.next();
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
  });

  it('sends nothing to a disabled user', async () => {
    const { user } = await newUser();
    await db.updateUser(user.id, { disabled: 1 });
    expect(await push.sendPushToUser(user.id, { kind: 'ding', title: 'x', tag: 'x' })).toEqual({ sent: 0, failed: 0 });
  });
});

it('logs failures the Ring library only reports to its own logger', async () => {
  const { logError } = await import('ring-client-api/util');
  const { logger } = await import('../src/logger.js');
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  logError('Failed to connect push notification receiver');
  logError({ headers: { authorization: 'secret' } } as any);
  expect(warn.mock.calls.map(([line]) => line)).toEqual([
    'Ring: Failed to connect push notification receiver',
    'Ring: [object Object]'
  ]);
  warn.mockRestore();
});

it('leaves push contents out of the log', async () => {
  const { logDebug } = await import('ring-client-api/util');
  const { logger } = await import('../src/logger.js');
  const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
  logDebug('Received push notification in unknown format');
  logDebug(JSON.stringify({ data: { address: 'private' } }));
  expect(debug.mock.calls.map(([line]) => line)).toEqual([
    'Ring: Received push notification in unknown format'
  ]);
  debug.mockRestore();
});

describe('push delivery', () => {
  it('removes expired subscriptions but keeps ones that failed temporarily', async () => {
    const { user, sub } = await newUser();
    const message = { kind: 'ding', title: 'x', tag: 'x' } as const;
    mocks.send.mockRejectedValueOnce(Object.assign(new Error('busy'), { statusCode: 503 }));
    expect(await push.sendPushToUser(user.id, message)).toEqual({ sent: 0, failed: 1 });
    expect(await db.hasPushSubscription(user.id, sub.endpoint)).toBe(true);
    mocks.send.mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode: 410 }));
    await push.sendPushToUser(user.id, message);
    expect(await db.hasPushSubscription(user.id, sub.endpoint)).toBe(false);
  });

  it('keeps one key pair and stores the private key encrypted', async () => {
    const key = await push.getVapidPublicKey();
    expect(await push.getVapidPublicKey()).toBe(key);
    const stored = await db.getSetting('vapid_private_key');
    expect(Buffer.from(crypto.decrypt(stored!), 'base64url')).toHaveLength(32);
  });

  it('replaces a private key that MASTER_KEY can no longer decrypt', async () => {
    const before = await push.getVapidPublicKey();
    const stored = (await db.getSetting('vapid_private_key'))!;
    await db.setSetting('vapid_private_key', Buffer.alloc(80, 1).toString('base64'));
    vi.resetModules();
    const freshDb = await import('../src/db.js');
    await freshDb.initDb();
    try {
      const fresh = await import('../src/pushNotifications.js');
      expect(await fresh.getVapidPublicKey()).not.toBe(before);
    } finally {
      await freshDb.closeDb();
      await db.setSetting('vapid_public_key', before);
      await db.setSetting('vapid_private_key', stored);
    }
  });

  it.each([
    'http://fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x',
    'https://fcm.googleapis.com.evil.test/x',
    'https://evil.test/fcm.googleapis.com',
    'https://127.0.0.1/x',
    'https://user@fcm.googleapis.com/x',
    'not a url'
  ])('refuses endpoint %s', (endpoint) => {
    expect(push.parsePushSubscription({ ...subscription('x'), endpoint })).toBeNull();
  });

  it.each([
    'https://fcm.googleapis.com/fcm/send/x',
    'https://updates.push.services.mozilla.com/wpush/v2/x',
    'https://web.push.apple.com/x',
    'https://wns2-par02p.notify.windows.com/w/?token=x'
  ])('accepts endpoint %s', (endpoint) => {
    expect(push.parsePushSubscription({ ...subscription('x'), endpoint })).not.toBeNull();
  });

  it('refuses malformed keys', () => {
    const { endpoint, keys } = subscription('x');
    expect(push.parsePushSubscription({ endpoint, keys: { ...keys, auth: 'short' } })).toBeNull();
    expect(push.parsePushSubscription({ endpoint })).toBeNull();
    expect(push.parsePushSubscription(null)).toBeNull();
  });
});

describe('notification routes', () => {
  async function login(username: string) {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookies = new Map<string, string>();
    const request = async (method: string, url: string, body?: unknown) => {
      const res = await fetch(base + url, {
        method,
        headers: {
          'content-type': 'application/json',
          cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
          'x-csrf-token': cookies.get('csrf_token') ?? ''
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      for (const cookie of res.headers.getSetCookie()) {
        const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
        cookies.set(name, value);
      }
      return { status: res.status, json: (await res.json()) as any };
    };
    await request('GET', '/api/auth/csrf');
    if (username) {
      expect((await request('POST', '/api/auth/login', { username, password: PASSWORD })).status).toBe(200);
    }
    return request;
  }

  it('requires a login', async () => {
    const request = await login('');
    expect((await request('GET', '/api/notifications/public-key')).status).toBe(401);
    expect((await request('POST', '/api/notifications/subscriptions', {})).status).toBe(401);
    expect((await request('POST', '/api/notifications/test')).status).toBe(401);
  });

  it('subscribes, starts listening, tests and unsubscribes', async () => {
    const { user, sub } = await newUser({ subscribed: false });
    const other = await newUser({ subscribed: false });
    const request = await login(user.username);
    const status = async (r = request) =>
      (await r('POST', '/api/notifications/subscriptions/status', { endpoint: sub.endpoint })).json.subscribed;

    expect((await request('GET', '/api/notifications/public-key')).json.publicKey).toBe(await push.getVapidPublicKey());
    expect(await status()).toBe(false);
    expect((await request('POST', '/api/notifications/subscriptions', { subscription: { endpoint: 'https://evil.test/' } })).status).toBe(400);
    expect((await request('POST', '/api/notifications/subscriptions', { subscription: sub, language: 'xx' })).status).toBe(200);
    expect(await status()).toBe(true);
    await vi.waitFor(() => expect(mocks.apis[0]?.intercom.onDing.observers).toHaveLength(1));

    expect((await request('POST', '/api/notifications/test')).json).toEqual({ sent: 1, failed: 0 });
    expect(payloads()[0].body).toBe('Notifications are working');

    // Another user can neither see nor remove it.
    const otherRequest = await login(other.user.username);
    expect(await status(otherRequest)).toBe(false);
    await otherRequest('DELETE', '/api/notifications/subscriptions', { endpoint: sub.endpoint });
    expect(await status()).toBe(true);

    expect((await request('DELETE', '/api/notifications/subscriptions', { endpoint: sub.endpoint })).status).toBe(200);
    expect(await status()).toBe(false);
  });
});
