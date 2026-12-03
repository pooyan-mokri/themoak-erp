import type { MoadianEnvironment } from './client';

/**
 * سامانه مودیان settings: plain data, no secrets (the certificate and private
 * key are stored apart, encrypted: src/lib/moadian/store.ts). Client-safe.
 */

export type MoadianSettings = {
  enabled: boolean;
  environment: MoadianEnvironment;
  /** شناسهٔ یکتای حافظهٔ مالیاتی, 6 characters. */
  memoryId: string;
  /** شماره اقتصادی / شناسه ملی فروشنده (tins). */
  sellerId: string;
  /** کد شعبه, optional. */
  branchCode: string;
  /** شناسهٔ کالا/خدمت for products without their own, optional. */
  defaultGoodsId: string;
  /** کد واحد اندازه‌گیری, optional. */
  measureUnit: string;
};

export const MOADIAN_DEFAULTS: MoadianSettings = {
  enabled: false,
  environment: 'SANDBOX',
  memoryId: '',
  sellerId: '',
  branchCode: '',
  defaultGoodsId: '',
  measureUnit: '',
};

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

/** The stored JSON (or a form's input) as settings; anything unreadable is its default. */
export function readMoadianSettings(raw: unknown): MoadianSettings {
  let value: any = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      value = null;
    }
  }
  if (!value || typeof value !== 'object') return { ...MOADIAN_DEFAULTS };
  return {
    enabled: value.enabled === true,
    environment: value.environment === 'PRODUCTION' ? 'PRODUCTION' : 'SANDBOX',
    memoryId: text(value.memoryId).toUpperCase(),
    sellerId: text(value.sellerId),
    branchCode: text(value.branchCode),
    defaultGoodsId: text(value.defaultGoodsId),
    measureUnit: text(value.measureUnit),
  };
}

/** What the certificate says, shown on the settings page; never the key. */
export type MoadianCertificateInfo = {
  subject: string;
  issuer: string;
  /** The subject SERIALNUMBER: the کد ملی / شناسه ملی it was issued to. */
  serialNumber: string | null;
  validFrom: string;
  validTo: string;
  fingerprint: string;
  savedAt: string;
};

export const MOADIAN_STATUS_LABELS: Record<string, string> = {
  PENDING: 'در صف ارسال',
  IN_PROGRESS: 'در حال بررسی',
  SUCCESS: 'تأیید شد',
  FAILED: 'رد شد',
  NOT_FOUND: 'یافت نشد',
  SEND_ERROR: 'خطای ارسال',
};

export function moadianStatusLabel(status: string): string {
  return MOADIAN_STATUS_LABELS[status] ?? status;
}
