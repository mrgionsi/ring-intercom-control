import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

vi.mock('../src/db.js', () => {
  const active = {
    startsAt: '2000-01-01T00:00:00Z',
    expiresAt: '2999-01-01T00:00:00Z',
    maxUses: null,
    uses: 0,
    userId: 7
  };
  const links: Record<string, object> = {
    'valid-token': { ...active, disabled: 0 },
    'disabled-token': { ...active, disabled: 1 },
    'scheduled-token': { ...active, disabled: 0, startsAt: '2998-01-01T00:00:00Z' },
    'expired-token': { ...active, disabled: 0, expiresAt: '2001-01-01T00:00:00Z' },
    'used-up-token': { ...active, disabled: 0, maxUses: 2, uses: 2 }
  };
  return {
    getGuestLinkByToken: vi.fn(async (token: string) =>
      links[token] ? { token, ...links[token] } : null
    )
  };
});
vi.mock('../src/ring.js', () => ({ unlockIntercomForUser: vi.fn() }));

import {
  getGuestInstructionsDir,
  instructionCandidates,
  isGuestInstructionsPath,
  loadGuestInstructions,
  normalizeLanguage,
  resolveGuestAsset
} from '../src/guestInstructions.js';

let dir: string;
let outsideDir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'guest-instructions-'));
  outsideDir = mkdtempSync(path.join(os.tmpdir(), 'guest-outside-'));
  writeFileSync(path.join(outsideDir, 'secret.png'), 'secret');
  writeFileSync(path.join(outsideDir, 'en.html'), '<p>outside</p>');
  mkdirSync(path.join(dir, 'images'));
  writeFileSync(path.join(dir, 'images', 'door.jpg'), 'jpeg-bytes');
  writeFileSync(path.join(dir, 'map.pdf'), 'pdf-bytes');
  writeFileSync(path.join(dir, 'notes.txt'), 'not an asset');
  writeFileSync(path.join(dir, '.hidden.png'), 'hidden');
  symlinkSync(path.join(outsideDir, 'secret.png'), path.join(dir, 'link.png'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const name of ['en.html', 'it.html', 'pt.html', 'pt-br.html', 'default.html']) {
    rmSync(path.join(dir, name), { force: true });
  }
});

function writeLang(name: string, html: string) {
  writeFileSync(path.join(dir, `${name}.html`), html);
}

describe('language normalization', () => {
  it('normalizes case and underscores', () => {
    expect(normalizeLanguage('pt_BR')).toBe('pt-br');
    expect(normalizeLanguage(' IT ')).toBe('it');
  });

  it('rejects anything that is not a language tag', () => {
    expect(normalizeLanguage('../en')).toBeNull();
    expect(normalizeLanguage('en/../../etc/passwd')).toBeNull();
    expect(normalizeLanguage('')).toBeNull();
    expect(normalizeLanguage(['it'])).toBeNull();
    expect(normalizeLanguage(undefined)).toBeNull();
  });

  it('orders candidates from most specific to fallbacks', () => {
    expect(instructionCandidates('pt-BR')).toEqual(['pt-br', 'pt', 'default', 'en']);
    expect(instructionCandidates('en')).toEqual(['en', 'default']);
    expect(instructionCandidates('../x')).toEqual(['default', 'en']);
  });
});

describe('loadGuestInstructions fallback', () => {
  it('returns the exact language when present', async () => {
    writeLang('it', '<p>Ciao</p>');
    writeLang('en', '<p>Hello</p>');
    expect(await loadGuestInstructions('it', dir)).toEqual({ lang: 'it', html: '<p>Ciao</p>' });
  });

  it('falls back from a regional tag to the base language', async () => {
    writeLang('pt', '<p>Olá</p>');
    expect(await loadGuestInstructions('pt-BR', dir)).toEqual({ lang: 'pt', html: '<p>Olá</p>' });
  });

  it('prefers default.html over en.html for missing languages', async () => {
    writeLang('default', '<p>Default</p>');
    writeLang('en', '<p>Hello</p>');
    expect(await loadGuestInstructions('de', dir)).toEqual({ lang: 'default', html: '<p>Default</p>' });
  });

  it('falls back to en.html when there is no default.html', async () => {
    writeLang('en', '<p>Hello</p>');
    expect(await loadGuestInstructions('es', dir)).toEqual({ lang: 'en', html: '<p>Hello</p>' });
  });

  it('returns nulls when no file exists', async () => {
    expect(await loadGuestInstructions('it', dir)).toEqual({ lang: null, html: null });
  });

  it('returns nulls when the directory does not exist', async () => {
    expect(await loadGuestInstructions('it', path.join(dir, 'missing'))).toEqual({
      lang: null,
      html: null
    });
  });

  it('reads the directory from GUEST_INSTRUCTIONS_DIR', () => {
    vi.stubEnv('GUEST_INSTRUCTIONS_DIR', dir);
    expect(getGuestInstructionsDir()).toBe(path.resolve(dir));
    vi.stubEnv('GUEST_INSTRUCTIONS_DIR', '');
    expect(getGuestInstructionsDir()).toBe(path.resolve('./guest-instructions'));
  });
});

describe('resolveGuestAsset', () => {
  it('resolves images in subfolders and PDFs', async () => {
    expect(await resolveGuestAsset('images/door.jpg', dir)).toMatchObject({
      contentType: 'image/jpeg'
    });
    expect(await resolveGuestAsset('map.pdf', dir)).toMatchObject({
      contentType: 'application/pdf'
    });
  });

  it('refuses traversal, hidden files, other extensions and escaping symlinks', async () => {
    expect(await resolveGuestAsset('../guest-outside/secret.png', dir)).toBeNull();
    expect(await resolveGuestAsset('images/../../secret.png', dir)).toBeNull();
    expect(await resolveGuestAsset('.hidden.png', dir)).toBeNull();
    expect(await resolveGuestAsset('notes.txt', dir)).toBeNull();
    expect(await resolveGuestAsset('en.html', dir)).toBeNull();
    expect(await resolveGuestAsset('link.png', dir)).toBeNull();
    expect(await resolveGuestAsset('missing.png', dir)).toBeNull();
    expect(await resolveGuestAsset('door.jpg\0.png', dir)).toBeNull();
  });
});

describe('isGuestInstructionsPath', () => {
  it('matches only the instructions routes', () => {
    expect(isGuestInstructionsPath('/abc/instructions')).toBe(true);
    expect(isGuestInstructionsPath('/abc/instructions/assets/door.jpg')).toBe(true);
    expect(isGuestInstructionsPath('/abc')).toBe(false);
    expect(isGuestInstructionsPath('/abc/unlock')).toBe(false);
  });
});

describe('guest instructions routes', () => {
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

  it('returns instructions for a valid token with language fallback', async () => {
    vi.stubEnv('GUEST_INSTRUCTIONS_DIR', dir);
    writeLang('en', '<p>Hello</p>');
    const res = await fetch(`${baseUrl}/api/guest/valid-token/instructions?lang=it`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ lang: 'en', html: '<p>Hello</p>' });
  });

  it('serves instructions before the link starts', async () => {
    vi.stubEnv('GUEST_INSTRUCTIONS_DIR', dir);
    writeLang('en', '<p>Hello</p>');
    const res = await fetch(`${baseUrl}/api/guest/scheduled-token/instructions?lang=en`);
    expect(res.status).toBe(200);
  });

  it('returns 404 for unknown, disabled, expired and used-up tokens', async () => {
    vi.stubEnv('GUEST_INSTRUCTIONS_DIR', dir);
    writeLang('en', '<p>Hello</p>');
    for (const token of ['nope', 'disabled-token', 'expired-token', 'used-up-token']) {
      const res = await fetch(`${baseUrl}/api/guest/${token}/instructions?lang=en`);
      expect(res.status).toBe(404);
      const asset = await fetch(`${baseUrl}/api/guest/${token}/instructions/assets/images/door.jpg`);
      expect(asset.status).toBe(404);
    }
  });

  it('serves assets with a sandboxing CSP and refuses traversal', async () => {
    vi.stubEnv('GUEST_INSTRUCTIONS_DIR', dir);
    const res = await fetch(`${baseUrl}/api/guest/valid-token/instructions/assets/images/door.jpg`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    expect(await res.text()).toBe('jpeg-bytes');

    const traversal = await fetch(
      `${baseUrl}/api/guest/valid-token/instructions/assets/..%2F..%2Fsecret.png`
    );
    expect(traversal.status).toBe(404);
  });
});
