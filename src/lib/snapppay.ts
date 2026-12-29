import moment from 'moment-jalaali';
import { Prisma } from '@prisma/client';
import { balanceEffect } from '@/lib/balance-reconciliation';
import { snappPayAmounts, snappPayAmountsForCharged, type SnappPaySettings } from '@/lib/snapppay-amounts';
import {
  INPUT_VAT_CATEGORY,
  SALES_VAT_CATEGORY,
  SNAPPPAY_COMMISSION_CATEGORY,
  SNAPPPAY_FEE_INCOME_CATEGORY,
} from '@/lib/profit-rows';

/**
 * Snapp Pay installment sales in the store («اسنپ‌پی آفلاین»).
 *
 * The customer pays Snapp Pay in installments; that is between them. To us
 * Snapp Pay owes the sale, less its commission, and pays it in one deposit a
 * month, for all of the month's sales, into our bank (Saman). So a sale paid
 * with Snapp Pay is paid in full for the customer, and the money is owed by
 * Snapp Pay until its deposit comes in.
 *
 * Snapp Pay deducts its commission (commissionRate, 11%) and the VAT on it
 * (commissionVatRate, 10% of the commission) from all it charged: 12.1% at
 * the defaults. Amounts, for the share of the price paid with Snapp Pay
 * («base», src/lib/snapppay-amounts.ts):
 *  - fee: those deductions passed on to the customer (customerPaysFee), so
 *    that the store keeps the base: base + fee is the price of the goods to
 *    the Snapp Pay customer. 0 when the store bears them.
 *  - VAT on top of base + fee (vatRate, 10%): owed to the tax office
 *    (سامانه مودیان); the invoice shows it.
 *  - charged = base + fee + VAT: what the customer pays through Snapp Pay and
 *    what the cashier enters in Snapp Pay.
 *  - commission and its VAT on charged; the commission's VAT is an input VAT
 *    credit for us.
 *  - net = charged − commission − its VAT: what Snapp Pay deposits.
 *  For 28,000,000 with the fee passed on: fee 4,298,997, VAT 3,229,900,
 *  charged 35,528,897, commission 3,908,179, its VAT 390,818, net
 *  31,229,900, which less the VAT owed is the 28,000,000.
 *
 * In the books, at the sale, five rows on the Snapp Pay account (type
 * SNAPPPAY, «طلب از اسنپ‌پی»), all carrying the order: the sale's base as an
 * INCOME 'Sales' row (the customer's payment, as a till payment is), the fee
 * (INCOME, revenue, but not a payment toward the order's price), the VAT
 * (INCOME, not revenue), the commission (EXPENSE) and its VAT (EXPENSE, not an
 * expense). The account's balance is then what Snapp Pay owes us. Its monthly
 * deposit is a transfer from that account to the bank (src/actions/snapppay.ts).
 * A return or a cancel takes its share off the same account, so a refund on a
 * sale already paid out comes off the next deposit, as Snapp Pay does.
 *
 * Server only (no 'use server'), inside the caller's transaction.
 */

export {
  SNAPPPAY_DEFAULTS,
  readSnappPaySettings,
  snappPayAmounts,
  snappPayAmountsForCharged,
  type SnappPayAmounts,
  type SnappPayRates,
  type SnappPaySettings,
} from '@/lib/snapppay-amounts';

export const SNAPPPAY_SETTINGS_KEY = 'snapppay';
export const SNAPPPAY_ACCOUNT_TYPE = 'SNAPPPAY';
export const SNAPPPAY_ACCOUNT_NAME = 'اسنپ‌پی (طلب تسویه‌نشده)';
export const SNAPPPAY_LABEL = 'اسنپ‌پی';

export const SNAPPPAY_CHARGED_MISMATCH = 'مبلغ ثبت‌شده در اسنپ‌پی با سهم اسنپ‌پی از فاکتور نمی‌خواند؛ صفحه را تازه کنید و دوباره بفرستید.';

/** Account types that hold no money of ours: left out of «موجودی کل». */
export const NON_CASH_ACCOUNT_TYPES = ['EXPENSE', SNAPPPAY_ACCOUNT_TYPE];

/** Iran keeps +03:30 all year (src/lib/date-utils.ts). */
const TEHRAN_OFFSET = 210;

/**
 * When Snapp Pay deposits a sale made on `saleDate`: `settlementDay` of the
 * next Persian month, at noon in Tehran (the last day when the month is shorter).
 */
export function expectedPayoutDate(saleDate: Date, settlementDay: number): Date {
  const sale = moment(saleDate).utcOffset(TEHRAN_OFFSET);
  let year = sale.jYear();
  let month = sale.jMonth() + 1;
  if (month > 11) {
    month = 0;
    year += 1;
  }
  const day = Math.min(Math.max(1, settlementDay), moment.jDaysInMonth(year, month));
  return moment(`${year}/${month + 1}/${day} 12:00 +03:30`, 'jYYYY/jM/jD HH:mm Z').toDate();
}

/** The Persian month a date falls in, as «1405/09», in Tehran. */
export function jalaliMonthKey(date: Date): string {
  return moment(date).utcOffset(TEHRAN_OFFSET).format('jYYYY/jMM').replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
}

/** The Snapp Pay account, made on first use. */
export async function ensureSnappPayAccount(tx: any): Promise<string> {
  const existing = await tx.account.findFirst({ where: { type: SNAPPPAY_ACCOUNT_TYPE }, orderBy: { createdAt: 'asc' } });
  if (existing) return existing.id;
  const created = await tx.account.create({
    data: { name: SNAPPPAY_ACCOUNT_NAME, type: SNAPPPAY_ACCOUNT_TYPE, currency: 'TOMAN', balance: 0 },
  });
  return created.id;
}

/** The categories of the rows a Snapp Pay sale books besides the customer's payment. */
export const SNAPPPAY_FEE_CATEGORIES: readonly string[] = [
  SNAPPPAY_FEE_INCOME_CATEGORY,
  SALES_VAT_CATEGORY,
  SNAPPPAY_COMMISSION_CATEGORY,
  INPUT_VAT_CATEGORY,
];

/**
 * True for a row a Snapp Pay sale booked besides the payment: the fee passed
 * on, VAT, commission and its VAT. They are not the customer's payment, so they do not count
 * toward what the order says was paid, but a cancel removes them with it.
 */
export function isSnappPayFeeRow(row: { category?: string | null; account?: { type?: string | null } | null }): boolean {
  return row.account?.type === SNAPPPAY_ACCOUNT_TYPE && SNAPPPAY_FEE_CATEGORIES.includes(row.category ?? '');
}

type Row = {
  type: 'INCOME' | 'EXPENSE';
  amount: number;
  category: string;
  description: string;
};

/** Writes `rows` on the Snapp Pay account for the order and moves its balance by their sum. */
async function writeRows(
  tx: any,
  accountId: string,
  rows: Row[],
  common: { orderId: string; customerId?: string | null; date: Date; clientRequestId?: string | null; receiptUrl?: string | null },
): Promise<string[]> {
  const ids: string[] = [];
  let change = 0;
  for (const row of rows) {
    if (!(row.amount > 0)) continue;
    const created = await tx.transaction.create({
      data: {
        type: row.type,
        amount: new Prisma.Decimal(row.amount),
        amountInToman: new Prisma.Decimal(row.amount),
        currency: 'TOMAN',
        rateSnapshot: 1,
        accountId,
        category: row.category,
        description: row.description,
        orderId: common.orderId,
        customerId: common.customerId ?? undefined,
        date: common.date,
        // The first row carries the submission's id (src/lib/request-id.ts).
        clientRequestId: ids.length === 0 ? common.clientRequestId ?? undefined : undefined,
        receiptUrl: ids.length === 0 ? common.receiptUrl ?? undefined : undefined,
      },
    });
    ids.push(created.id);
    change += balanceEffect({ type: row.type, amount: row.amount });
  }
  if (change !== 0) {
    await tx.account.update({ where: { id: accountId }, data: { balance: { increment: new Prisma.Decimal(change) } } });
  }
  return ids;
}

/** How a sale's ledger rows name it: its order, and its Snapp Pay tracking code when there is one. */
export function snappPayRef(orderNumber: number, trackingCode?: string | null): string {
  return `سفارش #${orderNumber}${trackingCode ? ` - کد پیگیری ${trackingCode}` : ''}`;
}

/**
 * Books the share `base` of an order the customer paid with Snapp Pay: the
 * rows (above) and its SnappPaySale. With `charged`, the total the cashier
 * registered in Snapp Pay, the amounts are that total's
 * (snappPayAmountsForCharged), whose base must be `base`. Returns the payment
 * row's id.
 */
export async function bookSnappPaySale(
  tx: any,
  input: {
    order: { id: string; number: number; customerId?: string | null };
    base: number;
    charged?: number | null;
    trackingCode?: string | null;
    settings: SnappPaySettings;
    date: Date;
    clientRequestId?: string | null;
    customerName?: string;
  },
): Promise<string> {
  const { order, base, settings, date } = input;
  const amounts = (input.charged ? snappPayAmountsForCharged(input.charged, settings) : null) ?? snappPayAmounts(base, settings);
  if (amounts.base !== Math.round(base)) {
    throw new Error(SNAPPPAY_CHARGED_MISMATCH);
  }
  const accountId = await ensureSnappPayAccount(tx);
  const ref = snappPayRef(order.number, input.trackingCode);
  const ids = await writeRows(
    tx,
    accountId,
    [
      { type: 'INCOME', amount: amounts.base, category: 'Sales', description: `فروش اقساطی اسنپ‌پی - ${ref}${input.customerName ? ` - ${input.customerName}` : ''}` },
      { type: 'INCOME', amount: amounts.fee, category: SNAPPPAY_FEE_INCOME_CATEGORY, description: `کارمزد اسنپ‌پی دریافتی از مشتری - ${ref}` },
      { type: 'INCOME', amount: amounts.vat, category: SALES_VAT_CATEGORY, description: `مالیات بر ارزش افزوده فروش اسنپ‌پی - ${ref}` },
      { type: 'EXPENSE', amount: amounts.commission, category: SNAPPPAY_COMMISSION_CATEGORY, description: `کمیسیون اسنپ‌پی - ${ref}` },
      { type: 'EXPENSE', amount: amounts.commissionVat, category: INPUT_VAT_CATEGORY, description: `مالیات بر ارزش افزوده کمیسیون اسنپ‌پی - ${ref}` },
    ],
    { orderId: order.id, customerId: order.customerId, date, clientRequestId: input.clientRequestId },
  );
  await tx.snappPaySale.create({
    data: {
      orderId: order.id,
      trackingCode: input.trackingCode || null,
      baseAmount: amounts.base,
      feeAmount: amounts.fee,
      vatRate: settings.vatRate,
      vatAmount: amounts.vat,
      commissionRate: settings.commissionRate,
      commissionAmount: amounts.commission,
      commissionVatRate: settings.commissionVatRate,
      commissionVatAmount: amounts.commissionVat,
      installments: settings.installments,
      expectedPayoutDate: expectedPayoutDate(date, settings.settlementDay),
    },
  });
  return ids[0];
}

/**
 * A return's refund on a Snapp Pay order: up to what is left of the Snapp Pay
 * share comes off the Snapp Pay account (Snapp Pay refunds the customer and
 * takes it off its deposit), with that share's fee, VAT, commission and
 * commission VAT. Returns how much of `refund` it took; the rest is refunded as usual.
 */
export async function refundSnappPayShare(
  tx: any,
  input: { orderId: string; orderNumber: number; customerId?: string | null; refund: number; date: Date; clientRequestId?: string | null },
): Promise<number> {
  const sale = await tx.snappPaySale.findUnique({ where: { orderId: input.orderId } });
  if (!sale) return 0;
  const left = Number(sale.baseAmount);
  const base = Math.min(Math.max(0, input.refund), left);
  if (!(base > 0)) return 0;
  // The share's VAT and fees in proportion, the whole of what is left on the last refund.
  const share = (stored: unknown) => (base >= left ? Number(stored) : Math.round((Number(stored) * base) / left));
  const fee = share(sale.feeAmount ?? 0);
  const vat = share(sale.vatAmount);
  const commission = share(sale.commissionAmount);
  const commissionVat = share(sale.commissionVatAmount);
  const accountId = await ensureSnappPayAccount(tx);
  const ref = `سفارش #${input.orderNumber}`;
  await writeRows(
    tx,
    accountId,
    [
      { type: 'EXPENSE', amount: base, category: 'Return', description: `مرجوعی فروش اسنپ‌پی - ${ref}` },
      { type: 'EXPENSE', amount: fee, category: SNAPPPAY_FEE_INCOME_CATEGORY, description: `برگشت کارمزد اسنپ‌پی دریافتی از مشتری - ${ref}` },
      { type: 'EXPENSE', amount: vat, category: SALES_VAT_CATEGORY, description: `برگشت مالیات بر ارزش افزوده فروش اسنپ‌پی - ${ref}` },
      { type: 'INCOME', amount: commission, category: SNAPPPAY_COMMISSION_CATEGORY, description: `برگشت کمیسیون اسنپ‌پی - ${ref}` },
      { type: 'INCOME', amount: commissionVat, category: INPUT_VAT_CATEGORY, description: `برگشت مالیات بر ارزش افزوده کمیسیون اسنپ‌پی - ${ref}` },
    ],
    { orderId: input.orderId, customerId: input.customerId, date: input.date, clientRequestId: input.clientRequestId },
  );
  await tx.snappPaySale.update({
    where: { id: sale.id },
    data: {
      baseAmount: { decrement: base },
      feeAmount: { decrement: fee },
      vatAmount: { decrement: vat },
      commissionAmount: { decrement: commission },
      commissionVatAmount: { decrement: commissionVat },
    },
  });
  return base;
}

/** What Snapp Pay owes for each order now: the sum of its rows on the Snapp Pay account. */
export async function snappPayNetByOrder(client: any, orderIds: string[]): Promise<Map<string, number>> {
  const net = new Map<string, number>(orderIds.map((id) => [id, 0]));
  if (orderIds.length === 0) return net;
  const rows = await client.transaction.findMany({
    where: { orderId: { in: orderIds }, account: { type: SNAPPPAY_ACCOUNT_TYPE } },
    select: { orderId: true, type: true, amount: true, description: true },
  });
  for (const row of rows) {
    net.set(row.orderId, (net.get(row.orderId) ?? 0) + balanceEffect(row));
  }
  return net;
}

/** A SnappPaySale as plain numbers, for a page or the invoice. */
export function snappPayView(sale: any) {
  const base = Number(sale.baseAmount);
  const fee = Number(sale.feeAmount ?? 0);
  const vat = Number(sale.vatAmount);
  const commission = Number(sale.commissionAmount);
  const commissionVat = Number(sale.commissionVatAmount);
  return {
    trackingCode: sale.trackingCode ?? null,
    baseAmount: base,
    /** Snapp Pay's deductions the customer paid on top of the price, before VAT. */
    feeAmount: fee,
    vatRate: Number(sale.vatRate),
    vatAmount: vat,
    chargedAmount: base + fee + vat,
    commissionRate: Number(sale.commissionRate),
    commissionVatRate: Number(sale.commissionVatRate),
    commissionAmount: commission,
    commissionVatAmount: commissionVat,
    netAmount: base + fee + vat - commission - commissionVat,
    installments: sale.installments as number,
    expectedPayoutDate: sale.expectedPayoutDate as Date,
    settledAt: (sale.settlement?.date as Date | undefined) ?? null,
  };
}
export type SnappPayView = ReturnType<typeof snappPayView>;

/** The VAT now on an order's Snapp Pay share (0 when none): its invoice's tax, paid with it. */
export async function snappPayVatOn(client: any, orderId: string): Promise<number> {
  const sale = await client.snappPaySale.findUnique({ where: { orderId }, select: { vatAmount: true } });
  return sale ? Number(sale.vatAmount) : 0;
}
