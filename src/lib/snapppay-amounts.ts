/**
 * Snapp Pay's settings and amounts, plain data and arithmetic for both sides
 * (the POS and the settings page show them); src/lib/snapppay.ts explains them
 * and books them.
 */

export type SnappPaySettings = {
  enabled: boolean;
  /** Snapp Pay's commission, percent of what it charged the customer. */
  commissionRate: number;
  /** VAT charged to the customer on top of a Snapp Pay sale, percent. */
  vatRate: number;
  /** VAT Snapp Pay charges on its commission, percent. */
  commissionVatRate: number;
  /** Day of the next Persian month Snapp Pay deposits a month's sales. */
  settlementDay: number;
  /** The bank account the deposit lands on. */
  settlementAccountId: string | null;
  /** Installments the customer pays Snapp Pay in: printed on the invoice. */
  installments: number;
};

export const SNAPPPAY_DEFAULTS: SnappPaySettings = {
  enabled: false,
  commissionRate: 11,
  vatRate: 10,
  commissionVatRate: 10,
  settlementDay: 5,
  settlementAccountId: null,
  installments: 4,
};

const percent = (value: unknown, fallback: number) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : fallback;
};
const wholeIn = (value: unknown, min: number, max: number, fallback: number) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

/** The stored settings, each field checked; a missing or bad one is its default. */
export function readSnappPaySettings(raw: unknown): SnappPaySettings {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    enabled: value.enabled === true,
    commissionRate: percent(value.commissionRate, SNAPPPAY_DEFAULTS.commissionRate),
    vatRate: percent(value.vatRate, SNAPPPAY_DEFAULTS.vatRate),
    commissionVatRate: percent(value.commissionVatRate, SNAPPPAY_DEFAULTS.commissionVatRate),
    settlementDay: wholeIn(value.settlementDay, 1, 29, SNAPPPAY_DEFAULTS.settlementDay),
    settlementAccountId:
      typeof value.settlementAccountId === 'string' && value.settlementAccountId ? value.settlementAccountId : null,
    installments: wholeIn(value.installments, 1, 48, SNAPPPAY_DEFAULTS.installments),
  };
}

export type SnappPayRates = Pick<SnappPaySettings, 'vatRate' | 'commissionRate' | 'commissionVatRate'>;

export type SnappPayAmounts = {
  base: number;
  vat: number;
  /** What the customer pays Snapp Pay: base + VAT. */
  charged: number;
  commission: number;
  commissionVat: number;
  /** What Snapp Pay deposits: charged − commission − its VAT. */
  net: number;
};

/** Each amount in whole Toman. */
export function snappPayAmounts(base: number, rates: SnappPayRates): SnappPayAmounts {
  const vat = Math.round((base * rates.vatRate) / 100);
  const charged = base + vat;
  const commission = Math.round((charged * rates.commissionRate) / 100);
  const commissionVat = Math.round((commission * rates.commissionVatRate) / 100);
  return { base, vat, charged, commission, commissionVat, net: charged - commission - commissionVat };
}
