import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

vi.mock('../src/db.js', () => ({
  getGuestLinkByToken: vi.fn(async (token: string) =>
    token === 'owner7-token'
      ? {
          token,
          disabled: 0,
          userId: 7,
          startsAt: '2000-01-01T00:00:00Z',
          expiresAt: '2999-01-01T00:00:00Z',
          maxUses: null,
          uses: 0
        }
      : null
  )
}));
vi.mock('../src/ring.js', () => ({ unlockIntercomForUser: vi.fn() }));

import {
  getManagedInstructionsRoot,
  getUserInstructionsDir,
  readUserInstructions,
  saveUserImage,
  uploadedImagePath,
  writeUserInstructions
} from '../src/guestInstructionsStore.js';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('rest-of-png')
]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg')]);

let root: string;
let mounted: string;

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'gi-managed-'));
  mounted = mkdtempSync(path.join(os.tmpdir(), 'gi-mounted-'));
  writeFileSync(path.join(mounted, 'en.html'), '<p>From file</p>');
  writeFileSync(path.join(mounted, 'door.png'), PNG);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(mounted, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(path.join(root, 'users'), { recursive: true, force: true });
  vi.stubEnv('GUEST_INSTRUCTIONS_DATA_DIR', root);
  vi.stubEnv('GUEST_INSTRUCTIONS_DIR', mounted);
});

describe('managed instructions root', () => {
  it('defaults to guest-instructions-data next to DB_PATH', () => {
    vi.stubEnv('GUEST_INSTRUCTIONS_DATA_DIR', '');
    vi.stubEnv('DB_PATH', '/data/data.db');
    expect(getManagedInstructionsRoot()).toBe(path.resolve('/data/guest-instructions-data'));
  });

  it('does not overlap the host folder with the local defaults', () => {
    vi.stubEnv('GUEST_INSTRUCTIONS_DATA_DIR', '');
    vi.stubEnv('DB_PATH', './data.db');
    expect(getManagedInstructionsRoot()).not.toBe(path.resolve('./guest-instructions'));
  });

  it('rejects invalid user ids', () => {
    expect(() => getUserInstructionsDir(0, root)).toThrow();
    expect(() => getUserInstructionsDir(1.5, root)).toThrow();
  });
});

describe('writeUserInstructions / readUserInstructions', () => {
  it('saves per user and language, and deletes on empty content', async () => {
    await writeUserInstructions(7, 'it', '<p>Ciao</p>', root);
    await writeUserInstructions(8, 'it', '<p>Altro host</p>', root);
    const seven = await readUserInstructions(7, root);
    expect(seven.it).toBe('<p>Ciao</p>');
    expect(seven.en).toBeNull();
    expect((await readUserInstructions(8, root)).it).toBe('<p>Altro host</p>');

    await writeUserInstructions(7, 'it', '   ', root);
    expect((await readUserInstructions(7, root)).it).toBeNull();
  });

  it('rejects content over the size limit', async () => {
    await expect(
      writeUserInstructions(7, 'en', 'x'.repeat(256 * 1024 + 1), root)
    ).rejects.toThrow('at most');
  });
});

describe('saveUserImage', () => {
  it('stores images whose bytes match the declared type', async () => {
    const name = await saveUserImage(7, PNG, 'image/png', root);
    expect(name).toMatch(/^img-[a-f0-9]{16}\.png$/);
    expect(await uploadedImagePath(7, name, root)).toBe(
      path.join(getUserInstructionsDir(7, root), name)
    );
    // Another user cannot read it.
    expect(await uploadedImagePath(8, name, root)).toBeNull();
  });

  it('refuses mismatched, unsupported, empty or oversized files', async () => {
    await expect(saveUserImage(7, JPEG, 'image/png', root)).rejects.toThrow('does not match');
    await expect(saveUserImage(7, Buffer.from('<svg/>'), 'image/svg+xml', root)).rejects.toThrow('Unsupported');
    await expect(saveUserImage(7, Buffer.alloc(0), 'image/png', root)).rejects.toThrow('Empty');
    const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
    await expect(saveUserImage(7, big, 'image/png', root)).rejects.toThrow('too large');
  });

  it('only resolves generated image names', async () => {
    expect(await uploadedImagePath(7, '../../etc/passwd', root)).toBeNull();
    expect(await uploadedImagePath(7, 'it.html', root)).toBeNull();
  });
});

describe('editor and guest routes', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const express = (await import('express')).default;
    const editorRoutes = (await import('../src/routes/guestInstructions.js')).default;
    const guestRoutes = (await import('../src/routes/guest.js')).default;
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use((req, _res, next) => {
      const user = req.headers['x-test-user'];
      (req as any).session = user ? { auth: { id: Number(user) } } : {};
      next();
    });
    app.use('/api/guest-instructions', editorRoutes);
    app.use('/api', guestRoutes);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const asUser = (id: number, init: RequestInit = {}) => ({
    ...init,
    headers: { 'x-test-user': String(id), ...(init.headers ?? {}) }
  });

  it('requires authentication', async () => {
    expect((await fetch(`${baseUrl}/api/guest-instructions`)).status).toBe(401);
  });

  it('saves, reads and validates instructions', async () => {
    const put = await fetch(
      `${baseUrl}/api/guest-instructions/it`,
      asUser(7, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ html: '<p>Ciao</p>' })
      })
    );
    expect(put.status).toBe(200);
    const res = await fetch(`${baseUrl}/api/guest-instructions`, asUser(7));
    const body = await res.json();
    expect(body.languages.it).toBe('<p>Ciao</p>');
    expect(body.languages.en).toBeNull();

    const bad = await fetch(
      `${baseUrl}/api/guest-instructions/fr`,
      asUser(7, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ html: '<p>x</p>' })
      })
    );
    expect(bad.status).toBe(400);
  });

  it('uploads images and serves them to the owner and to guests', async () => {
    const upload = await fetch(
      `${baseUrl}/api/guest-instructions/images`,
      asUser(7, { method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG })
    );
    expect(upload.status).toBe(200);
    const { name } = await upload.json();

    const preview = await fetch(`${baseUrl}/api/guest-instructions/images/${name}`, asUser(7));
    expect(preview.status).toBe(200);
    expect(preview.headers.get('content-type')).toBe('image/png');
    expect((await fetch(`${baseUrl}/api/guest-instructions/images/${name}`, asUser(8))).status).toBe(404);

    const guest = await fetch(`${baseUrl}/api/guest/owner7-token/instructions/assets/${name}`);
    expect(guest.status).toBe(200);

    const wrongType = await fetch(
      `${baseUrl}/api/guest-instructions/images`,
      asUser(7, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hi' })
    );
    expect(wrongType.status).toBe(400);
  });

  it('prefers the owner instructions on the guest page and falls back to files', async () => {
    let res = await fetch(`${baseUrl}/api/guest/owner7-token/instructions?lang=en`);
    expect(await res.json()).toEqual({ lang: 'en', html: '<p>From file</p>' });
    expect(
      (await fetch(`${baseUrl}/api/guest/owner7-token/instructions/assets/door.png`)).status
    ).toBe(200);

    await writeUserInstructions(7, 'default', '<p>From editor</p>');
    res = await fetch(`${baseUrl}/api/guest/owner7-token/instructions?lang=es`);
    expect(await res.json()).toEqual({ lang: 'default', html: '<p>From editor</p>' });
    expect(existsSync(path.join(root, 'users', '7', 'default.html'))).toBe(true);
  });
});

describe('overlapping storage folders', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const express = (await import('express')).default;
    const guestRoutes = (await import('../src/routes/guest.js')).default;
    const app = express();
    app.use('/api', guestRoutes);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("never serves another account's images through the host fallback", async () => {
    // Misconfiguration: both folders point at the same place.
    vi.stubEnv('GUEST_INSTRUCTIONS_DATA_DIR', mounted);
    vi.stubEnv('GUEST_INSTRUCTIONS_DIR', mounted);
    const otherImage = await saveUserImage(8, PNG, 'image/png', mounted);
    const res = await fetch(
      `${baseUrl}/api/guest/owner7-token/instructions/assets/users/8/${otherImage}`
    );
    expect(res.status).toBe(404);
    // Normal host assets still work.
    expect(
      (await fetch(`${baseUrl}/api/guest/owner7-token/instructions/assets/door.png`)).status
    ).toBe(200);
    rmSync(path.join(mounted, 'users'), { recursive: true, force: true });
  });
});
