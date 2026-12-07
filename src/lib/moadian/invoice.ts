import { generateTaxId, invoiceSerialHex } from './taxid';

/**
 * The Moadian invoice (RC_IITP §9-3) of one sale, in Rial, as plain data: the
 * JSON that is signed. Plain functions, no I/O.
 *
 * Type 2 invoice (inty 2, no buyer details), sales pattern (inp 1). Amounts
 * are the ERP's Toman × 10, whole Rials. Each line's price before discount is
 * quantity × unit price (`prdis = am × fee`); the order's discount is spread
 * over the lines by their amount.
 *
 * VAT is charged only on the share paid through Snapp Pay (src/lib/snapppay.ts).
 * When the order was paid partly another way, each line is split by that
 * share: one part with VAT at the Snapp Pay rate, the rest at 0%, so the
 * invoice's totals are the order's.
 *
 * Snapp Pay's deductions passed on to the customer (the fee) are part of what
 * the Snapp Pay customer paid for the goods: they are spread over the Snapp Pay
 * parts, by their amount, as a higher unit price, and VAT is on them too. A
 * unit price is whole Rials, so a part's price is rounded up and the few
 * Rials over go to its discount: the part comes to its share plus its fee
 * exactly.
 */

export type MoadianLineSource = {
  name: string;
  /** Units still sold. */
  quantity: number;
  /** Unit price, Toman. */
  unitPrice: number;
  /** The product's 13-digit شناسه کالا/خدمت, if it has one. */
  goodsId: string | null;
};

export type MoadianOrderSource = {
  orderNumber: number;
  issuedAt: Date;
  lines: MoadianLineSource[];
  /** Order discount, Toman. */
  discount: number;
  /** The Snapp Pay share before VAT, Toman. */
  snappBase: number;
  /** VAT rate on the Snapp Pay share, percent. */
  vatRate: number;
  /** Snapp Pay's deductions the customer paid on top of the share, before VAT, Toman. */
  snappFee?: number;
};

export type MoadianInvoiceOptions = {
  memoryId: string;
  /** شماره اقتصادی / شناسه ملی فروشنده (tins). */
  sellerId: string;
  /** کد شعبه (sbc), optional. */
  branchCode?: string | null;
  /** Used for products without their own شناسه کالا. */
  defaultGoodsId?: string | null;
  /** کد واحد اندازه‌گیری (mu), optional. */
  measureUnit?: string | null;
};

export type MoadianInvoiceKind = 'ORIGINAL' | 'CANCEL';

/** ins: 1 اصلی، 3 ابطالی. */
export const INVOICE_SUBJECT: Record<MoadianInvoiceKind, number> = { ORIGINAL: 1, CANCEL: 3 };

export type MoadianBodyItem = {
  sstid: string;
  sstt: string;
  mu?: string;
  am: number;
  fee: number;
  prdis: number;
  dis: number;
  adis: number;
  vra: number;
  vam: number;
  tsstam: number;
};

export type MoadianHeader = {
  taxid: string;
  indatim: number;
  indati2m: number;
  inty: number;
  inno: string;
  irtaxid?: string;
  inp: number;
  ins: number;
  tins: string;
  sbc?: string;
  tprdis: number;
  tdis: number;
  tadis: number;
  tvam: number;
  todam: number;
  tbill: number;
  setm: number;
  cap: number;
  insp: number;
};

export type MoadianInvoicePayload = { header: MoadianHeader; body: MoadianBodyItem[]; payments: never[] };

export class MoadianBuildError extends Error {}

export const GOODS_ID = /^\d{13}$/;

const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
/** Persian or Arabic digits to ASCII, spaces out: a شناسه pasted from a PDF. */
export function asciiDigits(value: string): string {
  return value
    .replace(/[۰-۹]/g, (d) => String(PERSIAN_DIGITS.indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String(ARABIC_DIGITS.indexOf(d)))
    .replace(/\s+/g, '');
}

const rial = (toman: number) => Math.round(toman * 10);
const round8 = (n: number) => Math.round(n * 1e8) / 1e8;

/** Splits `total` over `weights` in proportion, in whole units, summing exactly. */
function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0 || total === 0) return weights.map(() => 0);
  const shares = weights.map((w) => Math.floor((total * w) / sum));
  let left = total - shares.reduce((a, b) => a + b, 0);
  // The remainder to the largest weights first.
  const order = weights.map((w, i) => i).sort((a, b) => weights[b] - weights[a]);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) shares[order[k]]++;
  return shares;
}

/** The body lines and totals; throws MoadianBuildError on what the organization would refuse. */
export function buildMoadianBody(source: MoadianOrderSource, options: Pick<MoadianInvoiceOptions, 'defaultGoodsId' | 'measureUnit'>) {
  const lines = source.lines.filter((line) => line.quantity > 0);
  if (!lines.length) throw new MoadianBuildError('سفارش کالای فروخته‌شده‌ای ندارد.');
  const fallback = options.defaultGoodsId ? asciiDigits(options.defaultGoodsId) : '';
  const missing: string[] = [];
  const priced = lines.map((line) => {
    const sstid = line.goodsId ? asciiDigits(line.goodsId) : fallback;
    if (!GOODS_ID.test(sstid)) missing.push(line.name);
    const fee = rial(line.unitPrice);
    return { line, sstid, fee, prdis: fee * line.quantity };
  });
  if (missing.length) {
    throw new MoadianBuildError(
      `شناسهٔ مالیاتی ۱۳ رقمی برای این کالاها نیست: ${missing.join('، ')}. آن را در کالا یا «شناسهٔ پیش‌فرض» تنظیمات مودیان وارد کنید.`,
    );
  }

  const tprdis = priced.reduce((sum, p) => sum + p.prdis, 0);
  const discount = Math.min(rial(source.discount), tprdis);
  const dis = allocate(discount, priced.map((p) => p.prdis));
  const adis = priced.map((p, i) => p.prdis - dis[i]);
  const tadis = tprdis - discount;
  const snapp = Math.min(rial(source.snappBase), tadis);
  if (snapp <= 0) throw new MoadianBuildError('این سفارش سهم اسنپ‌پی ندارد.');
  const snappShare = allocate(snapp, adis);
  const mu = options.measureUnit ? asciiDigits(options.measureUnit) : undefined;

  type Part = { p: (typeof priced)[number]; am: number; fee: number; prdis: number; dis: number; vra: number; share: number };
  const parts: Part[] = [];
  const push = (p: (typeof priced)[number], am: number, prdis: number, lineDis: number, vra: number, share: number) =>
    parts.push({ p, am, fee: p.fee, prdis, dis: lineDis, vra, share });
  priced.forEach((p, i) => {
    const share = snappShare[i];
    if (share >= adis[i]) {
      push(p, p.line.quantity, p.prdis, dis[i], source.vatRate, share);
      return;
    }
    // Split by the Snapp Pay share of this line.
    let prdisS = adis[i] > 0 ? Math.round((p.prdis * share) / adis[i]) : 0;
    let disS = prdisS - share;
    if (disS < 0 || disS > dis[i]) {
      prdisS = share + Math.min(dis[i], Math.max(0, disS));
      disS = prdisS - share;
    }
    const amS = round8((p.line.quantity * prdisS) / p.prdis);
    if (share > 0) push(p, amS, prdisS, disS, source.vatRate, share);
    if (p.prdis - prdisS > 0) push(p, round8(p.line.quantity - amS), p.prdis - prdisS, dis[i] - disS, 0, 0);
  });

  // The fee passed on, over the Snapp Pay parts by their share, as a higher unit price.
  const snappParts = parts.filter((part) => part.share > 0);
  const fees = allocate(Math.max(0, rial(source.snappFee ?? 0)), snappParts.map((part) => part.share));
  snappParts.forEach((part, k) => {
    if (!(fees[k] > 0) || !(part.am > 0)) return;
    const target = part.prdis - part.dis + fees[k];
    part.fee = Math.ceil((part.prdis + fees[k]) / part.am - 1e-9);
    part.prdis = Math.round(part.am * part.fee);
    part.dis = part.prdis - target;
  });

  const body: MoadianBodyItem[] = parts.map(({ p, am, fee, prdis, dis: lineDis, vra }) => {
    const lineAdis = prdis - lineDis;
    const vam = Math.round((lineAdis * vra) / 100);
    return { sstid: p.sstid, sstt: p.line.name, mu, am, fee, prdis, dis: lineDis, adis: lineAdis, vra, vam, tsstam: lineAdis + vam };
  });
  const total = (key: 'prdis' | 'dis' | 'adis' | 'vam') => body.reduce((sum, item) => sum + item[key], 0);
  const tvam = total('vam');
  const tadisAll = total('adis');
  return { body, tprdis: total('prdis'), tdis: total('dis'), tadis: tadisAll, tvam, tbill: tadisAll + tvam, snapp };
}

/** The whole invoice, with its tax id from the serial. */
export function buildMoadianInvoice(
  source: MoadianOrderSource,
  options: MoadianInvoiceOptions,
  serial: number,
): MoadianInvoicePayload {
  const built = buildMoadianBody(source, options);
  const indatim = source.issuedAt.getTime();
  const header: MoadianHeader = {
    taxid: generateTaxId(options.memoryId, serial, source.issuedAt),
    indatim,
    indati2m: indatim,
    inty: 2,
    inno: invoiceSerialHex(serial),
    inp: 1,
    ins: INVOICE_SUBJECT.ORIGINAL,
    tins: asciiDigits(options.sellerId),
    sbc: options.branchCode ? asciiDigits(options.branchCode) : undefined,
    tprdis: built.tprdis,
    tdis: built.tdis,
    tadis: built.tadis,
    tvam: built.tvam,
    todam: 0,
    tbill: built.tbill,
    // Settled in full at the sale: Snapp Pay pays the store, the customer owes Snapp Pay.
    setm: 1,
    cap: built.tbill,
    insp: 0,
  };
  return { header, body: built.body, payments: [] };
}

/**
 * The cancellation (ابطال, ins 3) of a sent invoice: the same invoice, with a
 * new serial and tax id, pointing at the original's tax id. Its issue time
 * stays the original's, so the new tax id carries the same day.
 */
export function buildCancellation(original: MoadianInvoicePayload, memoryId: string, serial: number): MoadianInvoicePayload {
  const issuedAt = new Date(original.header.indatim);
  return {
    ...original,
    header: {
      ...original.header,
      taxid: generateTaxId(memoryId, serial, issuedAt),
      inno: invoiceSerialHex(serial),
      ins: INVOICE_SUBJECT.CANCEL,
      irtaxid: original.header.taxid,
    },
  };
}
