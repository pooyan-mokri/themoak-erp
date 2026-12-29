/**
 * Snapp Pay's settings and amounts, plain data and arithmetic for both sides
 * (the POS and the settings page show them); src/lib/snapppay.ts explains them
 * and books them.
 */

export type SnappPaySettings = {
  enabled: boolean;
  /** Snapp Pay's commission before the VAT on it, percent of what it charged the customer. */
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
  /**
   * Whether the customer bears Snapp Pay's deductions (its commission and the
   * VAT on it): the price is raised so that the store, after them and after
   * the VAT it owes, keeps the price (snappPayAmounts). Off by default: the
   * deductions are the store's cost of selling, and the customer pays only
   * the price plus the VAT we owe to Moadian.
   */
  customerPaysFee: boolean;
};

export const SNAPPPAY_DEFAULTS: SnappPaySettings = {
  enabled: false,
  // Its 11% includes the 10% VAT on it (deposit of 1405/09: 89% of the month's sales).
  commissionRate: 10,
  vatRate: 10,
  commissionVatRate: 10,
  settlementDay: 5,
  settlementAccountId: null,
  installments: 4,
  customerPaysFee: false,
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
    // Off unless turned on.
    customerPaysFee: value.customerPaysFee === true,
  };
}

export type SnappPayRates = Pick<SnappPaySettings, 'vatRate' | 'commissionRate' | 'commissionVatRate'> &
  Partial<Pick<SnappPaySettings, 'customerPaysFee'>>;

export type SnappPayAmounts = {
  /** The share of the order's price paid with Snapp Pay. */
  base: number;
  /** Snapp Pay's deductions passed on to the customer, before VAT (0 when the store bears them). */
  fee: number;
  /** VAT on base + fee: owed to the tax office (سامانه مودیان). */
  vat: number;
  /** What the customer pays Snapp Pay, and what is entered in Snapp Pay: base + fee + VAT. */
  charged: number;
  commission: number;
  commissionVat: number;
  /** What Snapp Pay deposits: charged − commission − its VAT. */
  net: number;
};

/**
 * What is left of what Snapp Pay charged once it has taken its commission and
 * the VAT on it, as a fraction: 1 − 0.10 × 1.10 = 0.89 at the defaults.
 */
export function snappPayKeep(rates: SnappPayRates): number {
  return 1 - (rates.commissionRate / 100) * (1 + rates.commissionVatRate / 100);
}

/** What Snapp Pay takes from the `charged` total of a sale: its commission, and the VAT on it. */
export function snappPayCommission(charged: number, rates: Pick<SnappPayRates, 'commissionRate' | 'commissionVatRate'>) {
  const commission = Math.round((charged * rates.commissionRate) / 100);
  return { commission, commissionVat: Math.round((commission * rates.commissionVatRate) / 100) };
}

/**
 * The fraction of the taxable amount (base + fee) the store keeps after Snapp
 * Pay's deductions and the VAT it owes: (1 + VAT) × keep − VAT. The fee is set
 * so that this, times the taxable amount, is the base. Not positive when the
 * rates leave nothing to keep: then the fee cannot be passed on.
 */
export function snappPayFeeDivisor(rates: SnappPayRates): number {
  const vat = rates.vatRate / 100;
  return (1 + vat) * snappPayKeep(rates) - vat;
}

/**
 * Each amount in whole Toman, for the share `base` of a price paid with Snapp
 * Pay. Snapp Pay deducts its commission and the VAT on it from all it charged
 * (charged × 11% at the defaults). When the customer pays the fee, the
 * taxable amount is raised to base ÷ divisor, so that the deposit less the VAT
 * owed is the base.
 * Rounding to the Toman never leaves the store short; at most a Toman over.
 */
export function snappPayAmounts(base: number, rates: SnappPayRates): SnappPayAmounts {
  const at = (taxable: number) => {
    const vat = Math.round((taxable * rates.vatRate) / 100);
    const charged = taxable + vat;
    const { commission, commissionVat } = snappPayCommission(charged, rates);
    return { base, fee: taxable - base, vat, charged, commission, commissionVat, net: charged - commission - commissionVat };
  };
  const divisor = snappPayFeeDivisor(rates);
  if (!(rates.customerPaysFee !== false && divisor > 0 && base > 0)) return at(base);
  // The least price before VAT whose deposit, less the VAT, is the whole base:
  // the formula's, then a Toman or two up where rounding left the store short.
  let amounts = at(Math.ceil(base / divisor - 1e-9));
  for (let step = 0; step < 10 && amounts.net - amounts.vat < base; step++) amounts = at(base + amounts.fee + 1);
  return amounts;
}

/**
 * The amounts for a sale whose total in Snapp Pay is known: the cashier
 * registered `charged` in Snapp Pay (the price with VAT, and with the fee when
 * the customer pays it). The base is what, at these rates, comes to that
 * total; the VAT is what is left of it, so the total is exactly `charged`
 * (VAT on the base, rounded, can miss it by a Toman: 12,700,000 is
 * 11,545,455 + 1,154,545). Null when `charged` is not positive.
 */
export function snappPayAmountsForCharged(charged: number, rates: SnappPayRates): SnappPayAmounts | null {
  const total = Math.round(charged);
  if (!(total > 0)) return null;
  const vatRate = rates.vatRate / 100;
  const divisor = snappPayFeeDivisor(rates);
  const passOn = rates.customerPaysFee !== false && divisor > 0;
  // The base whose own total is nearest; where two are as near, the one nearest the exact quotient.
  const guess = Math.max(1, Math.round((total / (1 + vatRate)) * (passOn ? divisor : 1)));
  let best = snappPayAmounts(guess, rates);
  for (const step of [-1, 1, -2, 2, -3, 3]) {
    if (guess + step < 1) continue;
    const amounts = snappPayAmounts(guess + step, rates);
    if (Math.abs(amounts.charged - total) < Math.abs(best.charged - total)) best = amounts;
  }
  const vat = total - best.base - best.fee;
  const { commission, commissionVat } = snappPayCommission(total, rates);
  return { base: best.base, fee: best.fee, vat, charged: total, commission, commissionVat, net: total - commission - commissionVat };
}
