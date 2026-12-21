import path from 'path';
import crypto from 'crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';

/**
 * Guest instructions edited in the web UI (Guest Links page).
 *
 * Each host account gets its own folder under a writable data directory
 * (`GUEST_INSTRUCTIONS_DATA_DIR`, default `guest-instructions-data` next to
 * `DB_PATH`, i.e. `/data/guest-instructions-data` in the backend container;
 * deliberately different from the host-mounted `GUEST_INSTRUCTIONS_DIR`):
 *
 *   users/<userId>/<lang>.html   one file per language, same names and
 *                                fallback as the host-mounted folder
 *   users/<userId>/img-*.jpg     images uploaded from the editor
 *
 * The guest page uses these first and falls back to the read-only,
 * host-mounted `GUEST_INSTRUCTIONS_DIR`.
 */

export const EDITABLE_LANGUAGES = ['en', 'it', 'es', 'de', 'default'] as const;
export type EditableLanguage = (typeof EDITABLE_LANGUAGES)[number];

export const MAX_EDITED_HTML_BYTES = 256 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const IMAGE_TYPES: Record<string, { ext: string; matches: (b: Buffer) => boolean }> = {
  'image/png': {
    ext: 'png',
    matches: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  },
  'image/jpeg': {
    ext: 'jpg',
    matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
  },
  'image/gif': {
    ext: 'gif',
    matches: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8'
  },
  'image/webp': {
    ext: 'webp',
    matches: (b) =>
      b.subarray(0, 4).toString('latin1') === 'RIFF' &&
      b.subarray(8, 12).toString('latin1') === 'WEBP'
  }
};

export const UPLOADABLE_IMAGE_TYPES = Object.keys(IMAGE_TYPES);

export function isEditableLanguage(lang: unknown): lang is EditableLanguage {
  return typeof lang === 'string' && (EDITABLE_LANGUAGES as readonly string[]).includes(lang);
}

export function getManagedInstructionsRoot(): string {
  const configured = process.env.GUEST_INSTRUCTIONS_DATA_DIR?.trim();
  if (configured) return path.resolve(configured);
  const dbPath = path.resolve(process.env.DB_PATH?.trim() || './data.db');
  return path.join(path.dirname(dbPath), 'guest-instructions-data');
}

/** Folder holding every account's subfolder. */
export function getManagedUsersDir(root: string = getManagedInstructionsRoot()): string {
  return path.join(root, 'users');
}

export function getUserInstructionsDir(
  userId: number,
  root: string = getManagedInstructionsRoot()
): string {
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error('Invalid user id');
  }
  return path.join(getManagedUsersDir(root), String(userId));
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export async function readUserInstructions(
  userId: number,
  root?: string
): Promise<Record<EditableLanguage, string | null>> {
  const dir = getUserInstructionsDir(userId, root);
  const entries = await Promise.all(
    EDITABLE_LANGUAGES.map(async (lang) => [lang, await readIfExists(path.join(dir, `${lang}.html`))] as const)
  );
  return Object.fromEntries(entries) as Record<EditableLanguage, string | null>;
}

async function atomicWrite(filePath: string, data: string | Buffer): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, filePath);
}

/**
 * Save (or, for empty content, delete) the instructions for one language.
 */
export async function writeUserInstructions(
  userId: number,
  lang: EditableLanguage,
  html: string,
  root?: string
): Promise<void> {
  const filePath = path.join(getUserInstructionsDir(userId, root), `${lang}.html`);
  if (!html.trim()) {
    await rm(filePath, { force: true });
    return;
  }
  if (Buffer.byteLength(html, 'utf8') > MAX_EDITED_HTML_BYTES) {
    throw new Error(`Instructions must be at most ${MAX_EDITED_HTML_BYTES / 1024} KB`);
  }
  await atomicWrite(filePath, html);
}

/**
 * Store an uploaded image after checking its declared type against its
 * magic bytes. Returns the generated file name (e.g. `img-1a2b3c.jpg`).
 */
export async function saveUserImage(
  userId: number,
  data: Buffer,
  contentType: string,
  root?: string
): Promise<string> {
  const type = IMAGE_TYPES[contentType.split(';')[0].trim().toLowerCase()];
  if (!type) throw new Error('Unsupported image type');
  if (data.length === 0) throw new Error('Empty image');
  if (data.length > MAX_IMAGE_BYTES) throw new Error('Image is too large');
  if (!type.matches(data)) throw new Error('File content does not match its image type');
  const name = `img-${crypto.randomBytes(8).toString('hex')}.${type.ext}`;
  await atomicWrite(path.join(getUserInstructionsDir(userId, root), name), data);
  return name;
}

const IMAGE_NAME_PATTERN = /^img-[a-f0-9]{16}\.(png|jpg|gif|webp)$/;

export function isUploadedImageName(name: unknown): name is string {
  return typeof name === 'string' && IMAGE_NAME_PATTERN.test(name);
}

export async function uploadedImagePath(
  userId: number,
  name: string,
  root?: string
): Promise<string | null> {
  if (!isUploadedImageName(name)) return null;
  const filePath = path.join(getUserInstructionsDir(userId, root), name);
  try {
    return (await stat(filePath)).isFile() ? filePath : null;
  } catch {
    return null;
  }
}
