import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { loadCredentials, parseCertificate, type SigningCredentials } from './crypto';
import { MoadianClient } from './client';
import { readMoadianSettings, type MoadianCertificateInfo, type MoadianSettings } from './settings';

/**
 * Where the سامانه مودیان settings and signing material live (server-only).
 *
 * The certificate and private key are one SystemSetting row, encrypted with
 * AES-256-GCM under a key derived from AUTH_SECRET: the database alone does
 * not give the key away. They are written from the settings page and never
 * read back to a browser; only the certificate's description is.
 * A new AUTH_SECRET makes them unreadable: they are entered again.
 */

export const MOADIAN_SETTINGS_KEY = 'moadian';
export const MOADIAN_CREDENTIALS_KEY = 'moadian.credentials';

// Prisma's client or a transaction (the repo passes either as any).
type Client = any;

function boxKey(): Buffer {
  const secret = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error('AUTH_SECRET تنظیم نشده؛ کلید مودیان را نمی‌توان رمز کرد.');
  return Buffer.from(hkdfSync('sha256', secret, 'themoak-erp', 'moadian-credentials', 32));
}

type Box = { iv: string; tag: string; data: string };

function seal(plaintext: string): Box {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', boxKey(), iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function open(box: Box): string {
  const decipher = createDecipheriv('aes-256-gcm', boxKey(), Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(box.data, 'base64')), decipher.final()]).toString('utf8');
}

export async function getMoadianSettings(client: Client): Promise<MoadianSettings> {
  const row = await client.systemSetting.findUnique({ where: { key: MOADIAN_SETTINGS_KEY } });
  return readMoadianSettings(row?.value ?? null);
}

export function certificateInfo(certificateText: string, savedAt = new Date()): MoadianCertificateInfo {
  const certificate = parseCertificate(certificateText);
  const serialNumber = /(?:^|\n)serialNumber=([^\n]+)/i.exec(certificate.subject)?.[1]?.trim() ?? null;
  return {
    subject: certificate.subject.replace(/\n/g, '، '),
    issuer: certificate.issuer.replace(/\n/g, '، '),
    serialNumber,
    validFrom: new Date(certificate.validFrom).toISOString(),
    validTo: new Date(certificate.validTo).toISOString(),
    fingerprint: certificate.fingerprint256,
    savedAt: savedAt.toISOString(),
  };
}

/** Checks that the key matches the certificate, then stores both, encrypted. */
export async function saveMoadianCredentials(client: Client, certificateText: string, privateKeyText: string): Promise<MoadianCertificateInfo> {
  loadCredentials(certificateText, privateKeyText);
  const info = certificateInfo(certificateText);
  const value = JSON.stringify({ v: 1, info, box: seal(JSON.stringify({ certificate: certificateText.trim(), privateKey: privateKeyText.trim() })) });
  await client.systemSetting.upsert({
    where: { key: MOADIAN_CREDENTIALS_KEY },
    update: { value },
    create: { key: MOADIAN_CREDENTIALS_KEY, value },
  });
  return info;
}

export async function deleteMoadianCredentials(client: Client): Promise<void> {
  await client.systemSetting.deleteMany({ where: { key: MOADIAN_CREDENTIALS_KEY } });
}

async function readStored(client: Client): Promise<{ info: MoadianCertificateInfo; box: Box } | null> {
  const row = await client.systemSetting.findUnique({ where: { key: MOADIAN_CREDENTIALS_KEY } });
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value);
    return parsed?.info && parsed?.box ? parsed : null;
  } catch {
    return null;
  }
}

export async function moadianCertificateInfo(client: Client): Promise<MoadianCertificateInfo | null> {
  return (await readStored(client))?.info ?? null;
}

export async function loadMoadianCredentials(client: Client): Promise<SigningCredentials> {
  const stored = await readStored(client);
  if (!stored) throw new Error('گواهی و کلید خصوصی سامانهٔ مودیان در تنظیمات وارد نشده است.');
  let parsed: { certificate: string; privateKey: string };
  try {
    parsed = JSON.parse(open(stored.box));
  } catch {
    throw new Error('کلید ذخیره‌شدهٔ مودیان خوانده نشد (AUTH_SECRET عوض شده؟)؛ گواهی و کلید را دوباره وارد کنید.');
  }
  return loadCredentials(parsed.certificate, parsed.privateKey);
}

/** Settings that can send: enabled, with a memory id and seller id. */
export function moadianReadiness(settings: MoadianSettings): string | null {
  if (!settings.enabled) return 'ارسال به سامانهٔ مودیان در تنظیمات فعال نیست.';
  if (!/^[0-9A-Z]{6}$/.test(settings.memoryId)) return 'شناسهٔ حافظهٔ مالیاتی در تنظیمات مودیان معتبر نیست.';
  if (!/^\d{10,14}$/.test(settings.sellerId)) return 'شماره اقتصادی / شناسهٔ ملی فروشنده در تنظیمات مودیان معتبر نیست.';
  return null;
}

export async function moadianClient(client: Client, settings: MoadianSettings, fetchImpl?: typeof fetch): Promise<MoadianClient> {
  return new MoadianClient({
    environment: settings.environment,
    memoryId: settings.memoryId,
    credentials: await loadMoadianCredentials(client),
    fetch: fetchImpl,
  });
}

/**
 * The next invoice serial of a fiscal memory. Call inside a transaction: the
 * advisory lock holds until it ends, so two sends never take the same serial.
 */
export async function nextMoadianSerial(tx: any, memoryId: string): Promise<number> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'moadian-serial:' + memoryId}))`;
  const last = await tx.moadianInvoice.aggregate({ where: { memoryId }, _max: { serial: true } });
  return (last._max.serial ?? 0) + 1;
}
