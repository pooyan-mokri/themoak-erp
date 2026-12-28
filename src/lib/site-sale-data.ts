/**
 * What the ERP keeps from a website order (docs/erp-prompt.md §3) beyond the
 * columns an ERP order already has. Written by src/lib/site-sale.ts into
 * Order.siteData; read by the order page and the printed invoice.
 */

/** The product a line lands on when its webId is unknown. */
export const SITE_UNKNOWN_SKU = 'SITE-UNKNOWN';
export const SITE_UNKNOWN_NAME = 'کالای ناشناختهٔ سایت';

export const TAG_NEEDS_REVIEW = 'نیازمند بررسی';
export const TAG_STOCK_SHORTAGE = 'کسری موجودی';

/** Website orders are reversed on the website, so the ERP never reverses them twice. */
export const WEBSITE_ORDER_LOCKED =
  'این سفارش از سایت آمده است؛ لغو، مرجوعی یا بازپرداخت آن را در پنل سایت ثبت کنید.';

export type SiteShipTo = {
  province: string | null;
  city: string | null;
  address: string | null;
  postal: string | null;
  note: string | null;
};

export type SiteUnknownLine = {
  webId: string | null;
  name: string | null;
  quantity: number;
  unitPrice: number;
  siteProductId: string | null;
};

export type SiteStatusEvent = {
  status: string;
  at: string;
  receivedAt: string;
  trackingCode: string | null;
  amount: number | null;
  restock: boolean | null;
  refundId: string | null;
  /** A decision taken in the ERP (SITE_DECISION_*): why, by whom, and the money row it booked. */
  note?: string | null;
  by?: string | null;
  accountId?: string | null;
  transactionId?: string | null;
};

/**
 * Decisions an admin records in the ERP on a website order's money
 * (src/actions/site-review.ts), kept in its history next to the site's own
 * events. The status is the words the order page shows.
 */
export const SITE_DECISION_REFUNDED = 'بازپرداخت ثبت‌شده در ERP';
export const SITE_DECISION_KEPT = 'بدون بازپرداخت (پول نگه داشته شد)';
export const SITE_DECISION_RECEIVED = 'دریافت پول ثبت‌شده در ERP';

export type SiteOrderData = {
  issuedAt: string;
  tag: string | null;
  customer: {
    name: string | null;
    mobile: string;
    email: string | null;
    siteId: string | null;
    ordersBefore: number | null;
  };
  shipTo: SiteShipTo | null;
  shipping: {
    zone: string | null;
    carrier: string | null;
    freight: number | null;
    free: boolean | null;
    trackingCode: string | null;
  } | null;
  payment: {
    gateway: string | null;
    trackId: string | null;
    refNumber: string | null;
    paidAt: string | null;
    amount: number;
    /** The site said it was a test payment. Absent on orders recorded before the flag existed. */
    sandbox?: boolean;
  };
  subtotal: number | null;
  discount: number;
  coupon: string | null;
  total: number;
  /**
   * Value added tax on the goods after the discount, inside `total`
   * (src/lib/site-vat.ts). Absent on orders that had none.
   */
  vat?: number;
  /** The VAT share of the site's refunds so far (src/lib/site-vat.ts). */
  vatRefunded?: number;
  unknownLines: SiteUnknownLine[];
  history: SiteStatusEvent[];
  /** Why the order carries «نیازمند بررسی», in words a person can act on. */
  review: string[];
};

/**
 * Why a website payment is not money the ERP may book as income, or null when
 * it is. The site sends trackId only from a payment the gateway settled (with
 * its paidAt); a payment marked by hand in the site's panel comes without one.
 */
export function unrealPayment(payment: {
  gateway?: string | null;
  trackId?: string | null;
  sandbox?: boolean;
}): 'sandbox' | 'untraced' | null {
  if (payment.sandbox === true || /sandbox|test/i.test(payment.gateway ?? '')) return 'sandbox';
  return payment.trackId ? null : 'untraced';
}

export function readSiteOrderData(value: unknown): SiteOrderData | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as SiteOrderData) : null;
}

/** One line for the address: province، city، address، کد پستی postal. */
export function formatShipTo(shipTo: SiteShipTo | null | undefined): string | null {
  if (!shipTo) return null;
  const parts = [shipTo.province, shipTo.city, shipTo.address, shipTo.postal ? `کد پستی ${shipTo.postal}` : null]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean);
  return parts.length ? parts.join('، ') : null;
}

// ── VAT (src/lib/site-vat.ts) ────────────────────────────────────────────────

/** The VAT still on a website order: what the site charged less its refunds' share. */
export function siteVatLeft(data: Pick<SiteOrderData, 'vat' | 'vatRefunded'> | null | undefined): number {
  return Math.max(0, (data?.vat ?? 0) - (data?.vatRefunded ?? 0));
}

/**
 * The VAT rate in percent, two decimals: the VAT over the goods after the
 * discount (freight carries none).
 */
export function siteVatRate(data: Pick<SiteOrderData, 'vat' | 'subtotal' | 'discount' | 'total' | 'shipping'>): number {
  const vat = data.vat ?? 0;
  const freight = data.shipping?.free ? 0 : data.shipping?.freight ?? 0;
  const goods = data.subtotal != null ? data.subtotal - data.discount : data.total - vat - freight;
  return vat > 0 && goods > 0 ? Math.round((vat * 10_000) / goods) / 100 : 0;
}
