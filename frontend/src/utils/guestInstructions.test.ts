import { describe, expect, it } from 'vitest';
import {
  isRelativeUrl,
  normalizeLinkUrl,
  sanitizeGuestInstructions,
  toAssetUrl,
  toStoredInstructions
} from './guestInstructions';

const BASE = '/api/guest/tok123/instructions/assets';

function sanitize(html: string): HTMLElement {
  const container = document.createElement('div');
  container.innerHTML = sanitizeGuestInstructions(html, BASE);
  return container;
}

describe('sanitizeGuestInstructions', () => {
  it('keeps headings, paragraphs, lists, links and images', () => {
    const out = sanitize(
      '<h2>Getting here</h2><p>Take <strong>bus 12</strong>.</p>' +
        '<ol><li>Gate</li><li>Door</li></ol>' +
        '<a href="https://maps.example.com/?q=1">Map</a>' +
        '<img src="https://example.com/door.jpg" alt="Front door">'
    );
    expect(out.querySelector('h2')?.textContent).toBe('Getting here');
    expect(out.querySelector('strong')?.textContent).toBe('bus 12');
    expect(out.querySelectorAll('ol li')).toHaveLength(2);
    expect(out.querySelector('a')?.getAttribute('href')).toBe('https://maps.example.com/?q=1');
    expect(out.querySelector('img')?.getAttribute('alt')).toBe('Front door');
  });

  it('removes scripts, styles, iframes, forms and event handlers', () => {
    const out = sanitize(
      '<script>alert(1)</script>' +
        '<style>body{display:none}</style>' +
        '<iframe src="https://evil.example"></iframe>' +
        '<form action="https://evil.example"><input name="pw"></form>' +
        '<img src="door.jpg" onerror="alert(1)">' +
        '<p onclick="alert(1)" style="position:fixed">Hi</p>' +
        '<svg><script>alert(1)</script></svg>' +
        '<object data="x.swf"></object><embed src="x.swf">'
    );
    const html = out.innerHTML;
    expect(html).not.toMatch(/script|style|iframe|form|input|onerror|onclick|svg|object|embed/i);
    expect(out.querySelector('p')?.textContent).toBe('Hi');
  });

  it('drops javascript: and data: URLs in links', () => {
    const out = sanitize(
      '<a href="javascript:alert(1)">x</a><a href="JaVaScRiPt:alert(1)">y</a>' +
        '<a href="data:text/html,<script>alert(1)</script>">z</a>'
    );
    for (const a of Array.from(out.querySelectorAll('a'))) {
      expect(a.getAttribute('href') ?? '').not.toMatch(/javascript|data:/i);
    }
  });

  it('rewrites relative image and link URLs to the asset route', () => {
    const out = sanitize(
      '<img src="front-door.jpg" alt="door"><img src="./images/gate 1.png">' +
        '<a href="map.pdf">Map</a>'
    );
    const [door, gate] = Array.from(out.querySelectorAll('img'));
    expect(door.getAttribute('src')).toBe(`${BASE}/front-door.jpg`);
    expect(gate.getAttribute('src')).toBe(`${BASE}/images/gate%201.png`);
    expect(out.querySelector('a')?.getAttribute('href')).toBe(`${BASE}/map.pdf`);
  });

  it('opens external links in a new tab without opener access', () => {
    const out = sanitize(
      '<a href="https://example.com" target="_self">x</a><a href="#wifi">wifi</a>' +
        '<a href="tel:+390000000">call</a><a href="map.pdf">map</a>'
    );
    const [external, anchor, tel, asset] = Array.from(out.querySelectorAll('a'));
    expect(external.getAttribute('target')).toBe('_blank');
    expect(external.getAttribute('rel')).toBe('noopener noreferrer');
    expect(asset.getAttribute('target')).toBe('_blank');
    expect(anchor.hasAttribute('target')).toBe(false);
    expect(tel.hasAttribute('target')).toBe(false);
  });

  it('lazy-loads images', () => {
    const out = sanitize('<img src="door.jpg">');
    expect(out.querySelector('img')?.getAttribute('loading')).toBe('lazy');
  });
});

describe('url helpers', () => {
  it('detects relative URLs', () => {
    expect(isRelativeUrl('door.jpg')).toBe(true);
    expect(isRelativeUrl('images/door.jpg')).toBe(true);
    expect(isRelativeUrl('https://x.test/a.jpg')).toBe(false);
    expect(isRelativeUrl('//x.test/a.jpg')).toBe(false);
    expect(isRelativeUrl('/abs.jpg')).toBe(false);
    expect(isRelativeUrl('mailto:host@example.com')).toBe(false);
    expect(isRelativeUrl('#top')).toBe(false);
    expect(isRelativeUrl('')).toBe(false);
  });

  it('builds asset URLs', () => {
    expect(toAssetUrl('./a b.jpg', `${BASE}/`)).toBe(`${BASE}/a%20b.jpg`);
  });

  it('keeps existing percent escapes instead of double-encoding them', () => {
    expect(toAssetUrl('images/gate%201.png', BASE)).toBe(`${BASE}/images/gate%201.png`);
    expect(toAssetUrl('images/gate 1.png', BASE)).toBe(`${BASE}/images/gate%201.png`);
  });

  it('encodes malformed escapes instead of throwing', () => {
    expect(toAssetUrl('bad%.png', BASE)).toBe(`${BASE}/bad%25.png`);
  });
});

describe('toStoredInstructions', () => {
  const EDITOR = '/api/guest-instructions/images';

  it('turns editor image URLs back into stored file names', () => {
    const stored = toStoredInstructions(
      `<p>Door</p><img src="${EDITOR}/img-0123456789abcdef.png" alt="door" loading="lazy">`,
      EDITOR
    );
    expect(stored).toBe('<p>Door</p><img src="img-0123456789abcdef.png" alt="door">');
  });

  it('round-trips through the editor and the guest page', () => {
    const original = '<h2>Hi</h2><ul><li>One</li></ul><img src="img-0123456789abcdef.jpg" alt="x">';
    const inEditor = sanitizeGuestInstructions(original, EDITOR);
    expect(toStoredInstructions(inEditor, EDITOR)).toBe(original);
  });

  it('sanitizes and drops link targets on save', () => {
    const stored = toStoredInstructions(
      '<p style="color:red" onclick="x()">Hi <a href="https://x.test" target="_blank" rel="noopener">x</a></p><script>bad()</script>',
      EDITOR
    );
    expect(stored).toBe('<p>Hi <a href="https://x.test">x</a></p>');
  });

  it('treats an editor with only empty lines as empty', () => {
    expect(toStoredInstructions('<p><br></p><div>&nbsp;</div>', EDITOR)).toBe('');
    expect(toStoredInstructions('<p class="MsoNormal"><br></p>', EDITOR)).toBe('');
    expect(toStoredInstructions('', EDITOR)).toBe('');
  });

  it('keeps image-only instructions', () => {
    expect(toStoredInstructions(`<p><img src="${EDITOR}/img-0123456789abcdef.png"></p>`, EDITOR)).toBe(
      '<p><img src="img-0123456789abcdef.png"></p>'
    );
  });

  it('does not throw on malformed escapes in pasted preview URLs', () => {
    expect(toStoredInstructions(`<img src="${EDITOR}/bad%.png" alt="x">`, EDITOR)).toBe(
      '<img src="bad%.png" alt="x">'
    );
  });
});

describe('normalizeLinkUrl', () => {
  it('keeps web, mail and phone links', () => {
    expect(normalizeLinkUrl('https://maps.example.com')).toBe('https://maps.example.com');
    expect(normalizeLinkUrl('mailto:host@example.com')).toBe('mailto:host@example.com');
    expect(normalizeLinkUrl('tel:+39000')).toBe('tel:+39000');
  });

  it('completes bare domains, emails and phone numbers', () => {
    expect(normalizeLinkUrl('maps.example.com/x')).toBe('https://maps.example.com/x');
    expect(normalizeLinkUrl('host@example.com')).toBe('mailto:host@example.com');
    expect(normalizeLinkUrl('+39 333 123 4567')).toBe('tel:+393331234567');
  });

  it('refuses other schemes and empty input', () => {
    expect(normalizeLinkUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeLinkUrl('data:text/html,x')).toBeNull();
    expect(normalizeLinkUrl('  ')).toBeNull();
  });
});
