// Optional HTTPS support for the frontend server.
//
// The production image is distroless (no shell, no openssl), so the
// self-signed certificate is built here with node:crypto and a tiny DER
// encoder instead of shelling out.
import { generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isIP } from 'node:net';

const SELF_SIGNED_VALIDITY_DAYS = 825;

// --- Minimal DER encoder -------------------------------------------------

function encodeLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, ...contents) {
  const body = Buffer.concat(contents);
  return Buffer.concat([Buffer.from([tag]), encodeLength(body.length), body]);
}

const sequence = (...items) => tlv(0x30, ...items);
const set = (...items) => tlv(0x31, ...items);
const octetString = (content) => tlv(0x04, content);
const bitString = (content) => tlv(0x03, Buffer.from([0x00]), content);
const utf8String = (value) => tlv(0x0c, Buffer.from(value, 'utf8'));
const asn1Null = () => Buffer.from([0x05, 0x00]);
const asn1Boolean = (value) => tlv(0x01, Buffer.from([value ? 0xff : 0x00]));
const explicit = (tagNumber, content) => tlv(0xa0 | tagNumber, content);

function integer(value) {
  let bytes = Buffer.isBuffer(value) ? value : Buffer.from([value]);
  // Strip redundant leading zeros, then keep the integer positive.
  while (bytes.length > 1 && bytes[0] === 0x00 && (bytes[1] & 0x80) === 0) {
    bytes = bytes.subarray(1);
  }
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0x00]), bytes]);
  return tlv(0x02, bytes);
}

function oid(dotted) {
  const parts = dotted.split('.').map(Number);
  const bytes = [40 * parts[0] + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk = [part & 0x7f];
    let remaining = Math.floor(part / 128);
    while (remaining > 0) {
      chunk.unshift((remaining & 0x7f) | 0x80);
      remaining = Math.floor(remaining / 128);
    }
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function time(date) {
  const iso = date.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z';
  // RFC 5280: UTCTime through 2049, GeneralizedTime from 2050.
  return date.getUTCFullYear() < 2050
    ? tlv(0x17, Buffer.from(iso.slice(2), 'ascii'))
    : tlv(0x18, Buffer.from(iso, 'ascii'));
}

function ipToBytes(address) {
  if (isIP(address) === 4) return Buffer.from(address.split('.').map(Number));
  // IPv6: expand "::" and pack 8 groups of 16 bits.
  const [head, tail = ''] = address.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const missing = address.includes('::') ? 8 - headGroups.length - tailGroups.length : 0;
  const groups = [...headGroups, ...Array(missing).fill('0'), ...tailGroups];
  const out = Buffer.alloc(16);
  groups.forEach((group, index) => out.writeUInt16BE(parseInt(group, 16) || 0, index * 2));
  return out;
}

// --- Self-signed certificate ---------------------------------------------

export function generateSelfSignedCertificate(hosts) {
  const names = hosts.length > 0 ? hosts : ['localhost'];
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sha256WithRsa = sequence(oid('1.2.840.113549.1.1.11'), asn1Null());
  const commonName = names.find((name) => !isIP(name)) || names[0];
  const subject = sequence(set(sequence(oid('2.5.4.3'), utf8String(commonName))));

  const notBefore = new Date(Date.now() - 60 * 60 * 1000);
  const notAfter = new Date(notBefore.getTime() + SELF_SIGNED_VALIDITY_DAYS * 24 * 60 * 60 * 1000);

  const subjectAltNames = names.map((name) =>
    isIP(name) ? tlv(0x87, ipToBytes(name)) : tlv(0x82, Buffer.from(name, 'ascii'))
  );
  const extensions = sequence(
    // basicConstraints: CA=false (critical)
    sequence(oid('2.5.29.19'), asn1Boolean(true), octetString(sequence())),
    // keyUsage: digitalSignature + keyEncipherment (critical)
    sequence(oid('2.5.29.15'), asn1Boolean(true), octetString(bitString(Buffer.from([0xa0])))),
    // extKeyUsage: serverAuth
    sequence(oid('2.5.29.37'), octetString(sequence(oid('1.3.6.1.5.5.7.3.1')))),
    // subjectAltName
    sequence(oid('2.5.29.17'), octetString(sequence(...subjectAltNames)))
  );

  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  const tbsCertificate = sequence(
    explicit(0, integer(2)),
    integer(serial),
    sha256WithRsa,
    subject,
    sequence(time(notBefore), time(notAfter)),
    subject,
    publicKey.export({ type: 'spki', format: 'der' }),
    explicit(3, extensions)
  );
  const signature = sign('sha256', tbsCertificate, privateKey);
  const certificateDer = sequence(tbsCertificate, sha256WithRsa, bitString(signature));

  const base64 = certificateDer.toString('base64').match(/.{1,64}/g).join('\n');
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
}

// --- Configuration -------------------------------------------------------

function isTruthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value || '').trim());
}

/**
 * Resolve the TLS options from the environment.
 * Returns null when HTTPS is not enabled, so the server stays HTTP-only.
 */
export function loadTlsOptions(env = process.env, log = console) {
  const selfSigned = isTruthy(env.SSL_SELF_SIGNED);
  const enabled = isTruthy(env.ENABLE_SSL) || selfSigned || Boolean(env.SSL_CERT_PATH || env.SSL_KEY_PATH);
  if (!enabled) return null;

  const certPath = env.SSL_CERT_PATH || '/certs/cert.pem';
  const keyPath = env.SSL_KEY_PATH || '/certs/key.pem';
  const haveCert = existsSync(certPath);
  const haveKey = existsSync(keyPath);

  if (haveCert && haveKey) {
    const tls = { cert: readFileSync(certPath), key: readFileSync(keyPath) };
    const x509 = new X509Certificate(tls.cert);
    log.log(`HTTPS: using certificate ${certPath} (${x509.subject.replace(/\n/g, ', ')}, valid to ${x509.validTo})`);
    return tls;
  }

  if (!selfSigned) {
    throw new Error(
      `HTTPS is enabled but the certificate or key is missing (SSL_CERT_PATH=${certPath}, SSL_KEY_PATH=${keyPath}). ` +
        'Mount both files, or set SSL_SELF_SIGNED=true to generate a self-signed certificate.'
    );
  }

  const hosts = String(env.SSL_SELF_SIGNED_HOSTS || 'localhost,127.0.0.1')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean);
  const generated = generateSelfSignedCertificate(hosts);
  try {
    mkdirSync(dirname(certPath), { recursive: true });
    mkdirSync(dirname(keyPath), { recursive: true });
    writeFileSync(keyPath, generated.key, { mode: 0o600 });
    writeFileSync(certPath, generated.cert, { mode: 0o644 });
    log.log(`HTTPS: generated self-signed certificate for ${hosts.join(', ')} and saved it to ${certPath}`);
  } catch (error) {
    log.warn(
      `HTTPS: generated self-signed certificate for ${hosts.join(', ')}, but could not save it (${error.code || error.message}); ` +
        'it will change on every restart. Mount a writable volume at the certificate directory to keep it.'
    );
  }
  return { cert: generated.cert, key: generated.key };
}

export { isTruthy };
