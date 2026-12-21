import DOMPurify from 'dompurify';

/**
 * Sanitizer for the host-editable guest instructions (guest-instructions/<lang>.html).
 *
 * Only presentational markup survives: headings, paragraphs, lists, links,
 * images, tables and a few inline tags. Scripts, styles, event handlers,
 * forms, iframes and `javascript:` URLs are removed. Relative image and link
 * URLs are rewritten to the backend's asset route for the guest link, so hosts
 * can write `<img src="front-door.jpg">` next to their HTML file.
 */

export const ALLOWED_TAGS = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'br', 'hr', 'div', 'span', 'section', 'blockquote', 'pre', 'code',
  'strong', 'b', 'em', 'i', 'u', 's', 'small', 'mark', 'sub', 'sup',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'a', 'img', 'figure', 'figcaption',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
  'details', 'summary'
];

export const ALLOWED_ATTR = [
  'href', 'src', 'alt', 'title', 'width', 'height', 'loading',
  'colspan', 'rowspan', 'open', 'start', 'reversed', 'class'
];

const NON_RELATIVE_URL = /^(?:[a-z][a-z0-9+.-]*:|\/|#|\?)/i;

export function isRelativeUrl(url: string): boolean {
  const trimmed = url.trim();
  return trimmed !== '' && !NON_RELATIVE_URL.test(trimmed);
}

/** Decode a URL path segment, or return it unchanged if its escapes are malformed. */
function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Resolve a relative path against the asset route. Existing percent escapes
 * are kept (`gate%201.png` and `gate 1.png` give the same URL).
 */
export function toAssetUrl(url: string, assetBase: string): string {
  const cleaned = url.trim().replace(/^(?:\.\/)+/, '');
  const encoded = cleaned
    .split('/')
    .map((segment) => encodeURIComponent(safeDecode(segment)))
    .join('/');
  return `${assetBase.replace(/\/+$/, '')}/${encoded}`;
}

/**
 * Sanitize host-provided instructions HTML.
 * @param html raw file contents
 * @param assetBase URL that relative `src`/`href` values are resolved against,
 *   e.g. `/api/guest/<token>/instructions/assets`
 */
export function sanitizeGuestInstructions(html: string, assetBase: string): string {
  const purifier = DOMPurify(window);
  purifier.addHook('afterSanitizeAttributes', (node) => {
    const element = node as Element;
    if (element.tagName === 'IMG') {
      const src = element.getAttribute('src');
      if (src && isRelativeUrl(src)) {
        element.setAttribute('src', toAssetUrl(src, assetBase));
      }
      if (!element.hasAttribute('loading')) {
        element.setAttribute('loading', 'lazy');
      }
    }
    if (element.tagName === 'A') {
      const href = element.getAttribute('href');
      const relative = Boolean(href && isRelativeUrl(href));
      if (href && relative) {
        element.setAttribute('href', toAssetUrl(href, assetBase));
      }
      // Web pages and asset files open in a new tab; tel:, mailto: and
      // in-page anchors keep their default behaviour.
      if (href && (relative || /^https?:/i.test(href.trim()))) {
        element.setAttribute('target', '_blank');
        element.setAttribute('rel', 'noopener noreferrer');
      }
    }
  });
  return purifier.sanitize(html, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false
  });
}

/**
 * Prepare editor content for saving: sanitize with the same allowlist and turn
 * editor preview URLs (`<editorBase>/img-....png`) back into the relative file
 * names stored next to the HTML. Link targets are dropped; the guest page adds
 * them again when rendering.
 */
export function toStoredInstructions(html: string, editorBase: string): string {
  const prefix = `${editorBase.replace(/\/+$/, '')}/`;
  const purifier = DOMPurify(window);
  purifier.addHook('afterSanitizeAttributes', (node) => {
    const element = node as Element;
    const attr = element.tagName === 'IMG' ? 'src' : element.tagName === 'A' ? 'href' : null;
    if (!attr) return;
    const value = element.getAttribute(attr);
    if (value && value.startsWith(prefix)) {
      const stored = value
        .slice(prefix.length)
        .split('/')
        .map(safeDecode)
        .join('/');
      element.setAttribute(attr, stored);
    }
    if (element.tagName === 'IMG' && element.getAttribute('loading') === 'lazy') {
      element.removeAttribute('loading');
    }
  });
  const cleaned = purifier
    .sanitize(html, { ALLOWED_TAGS, ALLOWED_ATTR, ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false })
    .trim();
  // An editor left with only empty paragraphs or line breaks counts as empty,
  // whatever attributes those elements carry; images count as content.
  const probe = document.createElement('template');
  probe.innerHTML = cleaned;
  const hasText = (probe.content.textContent ?? '').replace(/\u00a0/g, ' ').trim() !== '';
  const hasMedia = probe.content.querySelector('img, hr, table') !== null;
  return hasText || hasMedia ? cleaned : '';
}

/**
 * Normalize a URL typed by the host: keep http(s), mailto and tel links, add
 * https:// to bare domains, refuse anything else.
 */
export function normalizeLinkUrl(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  if (/^(https?:\/\/|mailto:|tel:)/i.test(value)) return value;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  if (/^\+?[0-9][0-9 ()-]{5,}$/.test(value)) return `tel:${value.replace(/[^+0-9]/g, '')}`;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return `mailto:${value}`;
  return `https://${value}`;
}
