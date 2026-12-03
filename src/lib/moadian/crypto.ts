import {
  X509Certificate,
  constants,
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';

/**
 * The JOSE layer of the Moadian v2 API (RC_TICS §5, §7):
 * - a compact JWS, RS256, whose protected header is exactly
 *   {alg, crit:["sigT"], sigT, x5c:[certificate DER, standard base64]}, for
 *   both the per-request bearer token and the invoice;
 * - the invoice JWS sealed in a compact JWE, RSA-OAEP-256 + A256GCM, to one
 *   of the tax organization's public keys (its id as `kid`).
 *
 * Server-only (node:crypto). The verify/decrypt halves exist for the tests'
 * mock of the tax organization.
 */

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');

export type SigningCredentials = {
  privateKey: KeyObject;
  /** The certificate, DER in standard base64: the x5c entry. */
  certificateBase64: string;
  certificate: X509Certificate;
};

/** Reads a PEM (or bare base64 DER) certificate and a PEM private key, and checks that they belong together. */
export function loadCredentials(certificateText: string, privateKeyText: string): SigningCredentials {
  const certificate = parseCertificate(certificateText);
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(privateKeyText.trim());
  } catch {
    throw new Error('کلید خصوصی خوانا نیست؛ فایل PEM کلید (BEGIN PRIVATE KEY) را وارد کنید.');
  }
  if (privateKey.asymmetricKeyType !== 'rsa') throw new Error('کلید خصوصی باید RSA باشد.');
  const probe = Buffer.from('moadian-key-check');
  const signature = sign('sha256', probe, privateKey);
  if (!verify('sha256', probe, certificate.publicKey, signature)) {
    throw new Error('کلید خصوصی با گواهی هم‌خوان نیست.');
  }
  return { privateKey, certificate, certificateBase64: certificate.raw.toString('base64') };
}

export function parseCertificate(text: string): X509Certificate {
  const trimmed = text.trim();
  try {
    if (trimmed.includes('BEGIN CERTIFICATE')) return new X509Certificate(trimmed);
    return new X509Certificate(Buffer.from(trimmed.replace(/\s+/g, ''), 'base64'));
  } catch {
    throw new Error('گواهی خوانا نیست؛ فایل گواهی (.crt یا .pem) را وارد کنید.');
  }
}

/** `sigT`: UTC, to the second, «2024-03-06T13:05:50Z». */
export function signingTime(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function signJws(payload: string, credentials: SigningCredentials, now = new Date()): string {
  const header = { alg: 'RS256', crit: ['sigT'], sigT: signingTime(now), x5c: [credentials.certificateBase64] };
  const input = `${b64url(JSON.stringify(header))}.${b64url(payload)}`;
  const signature = sign('sha256', Buffer.from(input, 'ascii'), credentials.privateKey);
  return `${input}.${b64url(signature)}`;
}

export type ServerKey = { id: string; key: string };

export function serverPublicKey(key: string): KeyObject {
  const text = key.trim();
  if (text.includes('BEGIN')) return createPublicKey(text);
  return createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' });
}

export function encryptJwe(plaintext: string, serverKey: ServerKey): string {
  const header = b64url(JSON.stringify({ alg: 'RSA-OAEP-256', enc: 'A256GCM', kid: serverKey.id }));
  const cek = randomBytes(32);
  const iv = randomBytes(12);
  const encryptedKey = publicEncrypt(
    { key: serverPublicKey(serverKey.key), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    cek,
  );
  const cipher = createCipheriv('aes-256-gcm', cek, iv);
  cipher.setAAD(Buffer.from(header, 'ascii'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [header, b64url(encryptedKey), b64url(iv), b64url(ciphertext), b64url(cipher.getAuthTag())].join('.');
}

/** The organization's side, for tests: the JWE's header and plaintext. */
export function decryptJwe(jwe: string, privateKey: KeyObject): { header: Record<string, unknown>; plaintext: string } {
  const [header, encryptedKey, iv, ciphertext, tag] = jwe.split('.');
  const cek = privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(encryptedKey, 'base64url'),
  );
  const decipher = createDecipheriv('aes-256-gcm', cek, Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(header, 'ascii'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8');
  return { header: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')), plaintext };
}

/** The organization's side, for tests: verifies a JWS against the certificate in its own x5c. */
export function verifyJws(jws: string): { header: Record<string, any>; payload: string; valid: boolean } {
  const [header, payload, signature] = jws.split('.');
  const parsed = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
  const certificate = new X509Certificate(Buffer.from(parsed.x5c?.[0] ?? '', 'base64'));
  const valid = verify(
    'sha256',
    Buffer.from(`${header}.${payload}`, 'ascii'),
    certificate.publicKey,
    Buffer.from(signature, 'base64url'),
  );
  return { header: parsed, payload: Buffer.from(payload, 'base64url').toString('utf8'), valid };
}

/**
 * The invoice as signed: compact JSON, with null, undefined and blank-string
 * fields left out (a blank optional field is refused, an absent one is not).
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(strip(value));
}

function strip(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strip);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      if (inner === null || inner === undefined) continue;
      if (typeof inner === 'string' && !inner.trim()) continue;
      out[key] = strip(inner);
    }
    return out;
  }
  return value;
}
