import path from 'path';
import { readFile, realpath, stat } from 'fs/promises';

/**
 * Host-editable guest instructions.
 *
 * Hosts drop one HTML fragment per language into a directory
 * (`GUEST_INSTRUCTIONS_DIR`, default `./guest-instructions`), e.g. `en.html`,
 * `it.html`, plus `default.html` as a catch-all, together with the images the
 * fragments reference. The backend only reads these files; the frontend
 * sanitizes the HTML before rendering it.
 */

export const DEFAULT_GUEST_INSTRUCTIONS_DIR = './guest-instructions';
export const MAX_INSTRUCTIONS_BYTES = 512 * 1024;

const LANGUAGE_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/;

/** File extensions that may be served from the instructions directory. */
export const ASSET_CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf'
};

export function getGuestInstructionsDir(): string {
  const configured = process.env.GUEST_INSTRUCTIONS_DIR?.trim();
  return path.resolve(configured || DEFAULT_GUEST_INSTRUCTIONS_DIR);
}

/**
 * Normalize a requested language (`it`, `pt-BR`, `de_DE`) to a lowercase tag,
 * or null when it is not a plausible language tag.
 */
export function normalizeLanguage(lang: unknown): string | null {
  if (typeof lang !== 'string') return null;
  const normalized = lang.trim().toLowerCase().replace(/_/g, '-');
  return LANGUAGE_PATTERN.test(normalized) ? normalized : null;
}

/**
 * Candidate file names, most specific first: `pt-br`, `pt`, `default`, `en`.
 */
export function instructionCandidates(lang: unknown): string[] {
  const candidates: string[] = [];
  const normalized = normalizeLanguage(lang);
  if (normalized) {
    candidates.push(normalized);
    const base = normalized.split('-')[0];
    if (base !== normalized) candidates.push(base);
  }
  for (const fallback of ['default', 'en']) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }
  return candidates;
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export type GuestInstructions = {
  /** The file that matched, e.g. `it` or `default`; null when none exists. */
  lang: string | null;
  html: string | null;
};

/**
 * Load the instructions for a language, falling back to the base language,
 * then `default.html`, then `en.html`. Returns nulls when no file exists.
 */
export async function loadGuestInstructions(
  lang: unknown,
  dir: string = getGuestInstructionsDir()
): Promise<GuestInstructions> {
  for (const candidate of instructionCandidates(lang)) {
    const filePath = path.join(dir, `${candidate}.html`);
    if (!(await isFile(filePath))) continue;
    const { size } = await stat(filePath);
    if (size > MAX_INSTRUCTIONS_BYTES) {
      throw new Error(
        `Guest instructions file ${candidate}.html exceeds ${MAX_INSTRUCTIONS_BYTES} bytes`
      );
    }
    const html = await readFile(filePath, 'utf8');
    return { lang: candidate, html };
  }
  return { lang: null, html: null };
}

/**
 * Resolve a requested asset path (e.g. `images/door.jpg`) to an absolute file
 * inside the instructions directory. Returns null for traversal attempts,
 * hidden files, disallowed extensions and missing files.
 */
export async function resolveGuestAsset(
  requested: unknown,
  dir: string = getGuestInstructionsDir(),
  excludeDir?: string
): Promise<{ filePath: string; contentType: string } | null> {
  if (typeof requested !== 'string' || !requested || requested.includes('\0')) {
    return null;
  }
  const segments = requested.split(/[\\/]+/).filter(Boolean);
  if (
    segments.length === 0 ||
    segments.some((segment) => segment.startsWith('.'))
  ) {
    return null;
  }
  const contentType =
    ASSET_CONTENT_TYPES[path.extname(requested).toLowerCase()];
  if (!contentType) return null;

  const root = path.resolve(dir);
  const filePath = path.resolve(root, ...segments);
  if (!filePath.startsWith(`${root}${path.sep}`)) return null;
  if (!(await isFile(filePath))) return null;
  // Refuse symlinks that point outside the instructions directory.
  const [realRoot, realFile] = await Promise.all([realpath(root), realpath(filePath)]);
  if (!realFile.startsWith(`${realRoot}${path.sep}`)) return null;
  if (excludeDir && (await isInside(realFile, excludeDir))) return null;
  return { filePath: realFile, contentType };
}

async function isInside(filePath: string, dir: string): Promise<boolean> {
  let realDir: string;
  try {
    realDir = await realpath(dir);
  } catch {
    realDir = path.resolve(dir);
  }
  return filePath === realDir || filePath.startsWith(`${realDir}${path.sep}`);
}

/** True for `/<token>/instructions` and `/<token>/instructions/assets/...`. */
export function isGuestInstructionsPath(pathname: string): boolean {
  return /^\/[^/]+\/instructions(?:\/|$)/.test(pathname);
}
