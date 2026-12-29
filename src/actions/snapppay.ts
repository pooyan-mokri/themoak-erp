'use server';

import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { revalidatePath } from 'next/cache';
import { prisma } from '@/lib/prisma';
import { auth } from '@/auth';
import { checkPermission, getCurrentRole, requirePermission } from '@/lib/access';
import { readSystemSetting } from '@/lib/system-settings';
import { logActivity } from '@/lib/activity-log';
import { bankCheckLock } from '@/lib/bank-check-lock';
import { DUPLICATE_REQUEST_MESSAGE, isDuplicateRequest, readRequestId } from '@/lib/request-id';
import { INVALID_RECEIPT_MESSAGE, readReceiptRef } from '@/lib/receipt-ref';
import { toLatinDigits } from '@/lib/digits';
import { readEntryDate } from '@/lib/entry-date';
import { syncInvoiceWithOrder } from '@/lib/sales-records';
import {
  INPUT_VAT_CATEGORY,
  SALES_VAT_CATEGORY,
  SNAPPPAY_COMMISSION_CATEGORY,
  SNAPPPAY_FEE_INCOME_CATEGORY,
  SNAPPPAY_SETTLEMENT_DIFF_CATEGORY,
} from '@/lib/profit-rows';
import { snappPayAmountsForCharged, snappPayCommission, snappPayFeeDivisor, type SnappPayAmounts } from '@/lib/snapppay-amounts';
import {
  SNAPPPAY_ACCOUNT_TYPE,
  SNAPPPAY_SETTINGS_KEY,
  ensureSnappPayAccount,
  jalaliMonthKey,
  readSnappPaySettings,
  snappPayNetByOrder,
  snappPayRef,
  snappPayView,
  type SnappPaySettings,
} from '@/lib/snapppay';

/**
 * Snapp Pay: its settings, what it owes, and its monthly deposits
 * (src/lib/snapppay.ts has the amounts and the rows a sale books).
 */

const TRANSFER_CATEGORY = 'انتقال وجه';
const OUT_PREFIX = '[خروج]';
const IN_PREFIX = '[ورود]';
const fmt = (n: number) => Math.round(n).toLocaleString('fa-IR');

type Result = { success: boolean; message: string };

async function bankAccounts() {
  return prisma.account.findMany({
    where: { type: 'BANK', currency: 'TOMAN' },
    select: { id: true, name: true, cardNumber: true, sheba: true },
    orderBy: { name: 'asc' },
  });
}

/** The settings, for the settings page. */
export async function getSnappPaySettingsForm(): Promise<{
  settings: SnappPaySettings;
  accounts: Array<{ id: string; name: string; cardNumber: string | null; sheba: string | null }>;
}> {
  await requirePermission('settings.manage');
  const [raw, accounts] = await Promise.all([readSystemSetting(SNAPPPAY_SETTINGS_KEY), bankAccounts()]);
  return { settings: readSnappPaySettings(raw), accounts };
}

export async function saveSnappPaySettings(input: SnappPaySettings): Promise<Result> {
  const denied = await checkPermission('settings.manage');
  if (denied) return denied;
  const settings = readSnappPaySettings(input);
  // What was typed must be what is stored: a value out of range is refused, not replaced by its default.
  const typed = input as Record<string, unknown>;
  for (const [key, label] of [
    ['commissionRate', 'درصد کمیسیون'],
    ['vatRate', 'درصد مالیات بر ارزش افزوده'],
    ['commissionVatRate', 'درصد مالیات کمیسیون'],
    ['settlementDay', 'روز واریز'],
    ['installments', 'تعداد اقساط'],
  ] as const) {
    if (Number(typed[key]) !== settings[key]) return { success: false, message: `${label} نامعتبر است.` };
  }
  if (settings.customerPaysFee && !(snappPayFeeDivisor(settings) > 0)) {
    return { success: false, message: 'با این درصدها نمی‌توان کارمزد را به مشتری منتقل کرد؛ درصدها را بررسی کنید.' };
  }
  if (settings.settlementAccountId) {
    const account = await prisma.account.findUnique({ where: { id: settings.settlementAccountId } });
    if (!account || account.type !== 'BANK' || account.currency !== 'TOMAN') {
      return { success: false, message: 'حساب واریز اسنپ‌پی باید یک حساب بانکی تومانی باشد.' };
    }
  } else if (settings.enabled) {
    return { success: false, message: 'برای فعال کردن اسنپ‌پی، حساب بانکی واریز را انتخاب کنید.' };
  }
  await prisma.systemSetting.upsert({
    where: { key: SNAPPPAY_SETTINGS_KEY },
    update: { value: JSON.stringify(settings) },
    create: { key: SNAPPPAY_SETTINGS_KEY, value: JSON.stringify(settings) },
  });
  const session = await auth();
  await logActivity(
    session?.user?.id,
    'UPDATE_SNAPPPAY_SETTINGS',
    `تنظیمات اسنپ‌پی: ${settings.enabled ? 'فعال' : 'غیرفعال'}، کمیسیون ${settings.commissionRate}٪، مالیات ${settings.vatRate}٪، واریز روز ${settings.settlementDay} ماه بعد، کارمزد به عهدهٔ ${settings.customerPaysFee ? 'مشتری' : 'فروشگاه'}`,
  );
  revalidatePath('/dashboard/settings/snapppay');
  revalidatePath('/dashboard/sales/pos');
  return { success: true, message: 'تنظیمات اسنپ‌پی ذخیره شد.' };
}

export type SnappPayPendingSale = {
  saleId: string;
  orderId: string;
  orderNumber: number;
  customerName: string | null;
  saleDate: Date;
  trackingCode: string | null;
  charged: number;
  vat: number;
  commission: number;
  commissionVat: number;
  /** What Snapp Pay owes for it now. */
  net: number;
  expectedPayoutDate: Date;
  /** What the settings' commission would make of it, when they are not the rates it was booked at. */
  netAtSettings: number | null;
};

export type SnappPayAdjustment = {
  saleId: string;
  orderId: string;
  orderNumber: number;
  customerName: string | null;
  /** What it changes the next deposit by: negative for a refund. */
  change: number;
};

type CommissionRates = Pick<SnappPaySettings, 'commissionRate' | 'commissionVatRate'>;
type SaleView = ReturnType<typeof snappPayView>;

/** Whether a sale with something left on it was booked at other commission rates than these. */
const differsFrom = (rates: CommissionRates, view: SaleView) =>
  view.chargedAmount > 0 && (view.commissionRate !== rates.commissionRate || view.commissionVatRate !== rates.commissionVatRate);

/** A sale's commission, its VAT and the deposit at these rates: what Snapp Pay charged stays. */
const atRates = (rates: CommissionRates, view: SaleView) => {
  const { commission, commissionVat } = snappPayCommission(view.chargedAmount, rates);
  return { commission, commissionVat, net: view.chargedAmount - commission - commissionVat };
};

/** Unsettled sales, and refunds on settled ones still to come off a deposit. */
async function owed(client: any, settings?: SnappPaySettings): Promise<{ pending: SnappPayPendingSale[]; adjustments: SnappPayAdjustment[] }> {
  const [unsettled, settled] = await Promise.all([
    client.snappPaySale.findMany({
      where: { settlementId: null, order: { status: { not: 'CANCELLED' } } },
      include: { order: { select: { id: true, number: true, createdAt: true, customer: { select: { name: true } } } } },
      orderBy: { expectedPayoutDate: 'asc' },
    }),
    client.snappPaySale.findMany({
      where: { settlementId: { not: null } },
      include: { order: { select: { id: true, number: true, customer: { select: { name: true } } } } },
    }),
  ]);
  const net = await snappPayNetByOrder(client, [...unsettled, ...settled].map((sale: any) => sale.orderId));
  const pending: SnappPayPendingSale[] = unsettled.map((sale: any) => {
    const view = snappPayView(sale);
    return {
      saleId: sale.id,
      orderId: sale.orderId,
      orderNumber: sale.order.number,
      customerName: sale.order.customer?.name ?? null,
      saleDate: sale.order.createdAt,
      trackingCode: view.trackingCode,
      charged: view.chargedAmount,
      vat: view.vatAmount,
      commission: view.commissionAmount,
      commissionVat: view.commissionVatAmount,
      net: net.get(sale.orderId) ?? 0,
      expectedPayoutDate: sale.expectedPayoutDate,
      netAtSettings: settings && differsFrom(settings, view) ? atRates(settings, view).net + (net.get(sale.orderId) ?? 0) - view.netAmount : null,
    };
  });
  const adjustments: SnappPayAdjustment[] = settled
    .map((sale: any) => ({
      saleId: sale.id,
      orderId: sale.orderId,
      orderNumber: sale.order.number,
      customerName: sale.order.customer?.name ?? null,
      change: (net.get(sale.orderId) ?? 0) - Number(sale.settledNet ?? 0),
    }))
    .filter((row: SnappPayAdjustment) => Math.abs(row.change) > 0.5);
  return { pending, adjustments };
}

export type SnappPaySettlementRow = {
  id: string;
  date: Date;
  accountName: string;
  expectedAmount: number;
  receivedAmount: number;
  adjustmentAmount: number;
  salesCount: number;
  note: string | null;
  receiptUrl: string | null;
};

export type SnappPayOverview = {
  settings: SnappPaySettings;
  accounts: Array<{ id: string; name: string; cardNumber: string | null; sheba: string | null }>;
  balance: number;
  pending: SnappPayPendingSale[];
  adjustments: SnappPayAdjustment[];
  settlements: SnappPaySettlementRow[];
};

/** The settlement page: what Snapp Pay owes, by deposit date, and its past deposits. */
export async function getSnappPayOverview(): Promise<SnappPayOverview> {
  await requirePermission('finance.view');
  const settings = readSnappPaySettings(await readSystemSetting(SNAPPPAY_SETTINGS_KEY));
  const [{ pending, adjustments }, account, settlements, accounts] = await Promise.all([
    owed(prisma, settings),
    prisma.account.findFirst({ where: { type: SNAPPPAY_ACCOUNT_TYPE }, orderBy: { createdAt: 'asc' } }),
    prisma.snappPaySettlement.findMany({
      orderBy: { date: 'desc' },
      take: 36,
      include: { account: { select: { name: true } }, _count: { select: { sales: true } } },
    }),
    bankAccounts(),
  ]);
  return {
    settings,
    accounts,
    /** What the Snapp Pay account says it owes: pending sales plus adjustments, and any difference left over. */
    balance: account ? Number(account.balance) : 0,
    pending,
    adjustments,
    settlements: settlements.map((row: any) => ({
      id: row.id,
      date: row.date,
      accountName: row.account.name,
      expectedAmount: Number(row.expectedAmount),
      receivedAmount: Number(row.receivedAmount),
      adjustmentAmount: Number(row.adjustmentAmount),
      salesCount: row._count.sales,
      note: row.note,
      receiptUrl: row.receiptUrl,
    })),
  };
}

/**
 * Books one Snapp Pay deposit: the sales it paid (saleIds) and every refund on
 * sales paid earlier. The money moves from the Snapp Pay account to the bank
 * as a transfer of what came in; if that differs from what the sales and
 * refunds add up to, the difference is booked as «مغایرت تسویه اسنپ‌پی».
 * expectedAmount is the figure the page showed, so a sale booked or refunded
 * since is not settled behind the user's back.
 */
export async function recordSnappPaySettlement(input: {
  saleIds: string[];
  accountId: string;
  receivedAmount: number;
  expectedAmount: number;
  date?: string;
  receiptUrl?: string;
  note?: string;
  requestId?: string;
}): Promise<Result> {
  const denied = await checkPermission('finance.manage');
  if (denied) return denied;
  const saleIds = Array.from(new Set((input.saleIds ?? []).filter((id) => typeof id === 'string' && id)));
  const received = Math.round(Number(input.receivedAmount));
  if (!(received >= 0)) return { success: false, message: 'مبلغ واریزی نامعتبر است.' };
  const when = readEntryDate(input.date, 'واریز');
  if (!when.ok) return { success: false, message: when.error };
  const receiptUrl = readReceiptRef(input.receiptUrl);
  if (receiptUrl === null) return { success: false, message: INVALID_RECEIPT_MESSAGE };
  const requestId = readRequestId(input.requestId);
  const note = (input.note ?? '').trim().slice(0, 500) || null;
  const session = await auth();

  try {
    const outcome = await prisma.$transaction(async (tx: any) => {
      // One deposit at a time: the second re-reads what the first settled.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('snapppay-settlement'))`;
      if (requestId && (await tx.transaction.findUnique({ where: { clientRequestId: requestId }, select: { id: true } }))) {
        return { duplicate: true as const };
      }
      const account = await tx.account.findUnique({ where: { id: input.accountId } });
      if (!account || account.type !== 'BANK' || account.currency !== 'TOMAN') {
        throw new Error('حساب واریز باید یک حساب بانکی تومانی باشد.');
      }
      const { pending, adjustments } = await owed(tx);
      const chosen = pending.filter((sale) => saleIds.includes(sale.saleId));
      if (chosen.length !== saleIds.length) {
        throw new Error('بعضی از فروش‌های انتخاب‌شده دیگر در انتظار تسویه نیستند؛ صفحه را تازه کنید.');
      }
      if (chosen.length === 0 && adjustments.length === 0) {
        throw new Error('هیچ فروشی برای این واریز انتخاب نشده است.');
      }
      const salesNet = chosen.reduce((sum, sale) => sum + sale.net, 0);
      const adjustmentAmount = adjustments.reduce((sum, row) => sum + row.change, 0);
      const expected = salesNet + adjustmentAmount;
      if (Math.abs(expected - Number(input.expectedAmount)) > 0.5) {
        throw new Error(
          `مبلغ مورد انتظار از وقتی صفحه باز شد تغییر کرده است (اکنون ${fmt(expected)} تومان)؛ صفحه را تازه کنید.`,
        );
      }

      const snappAccountId = await ensureSnappPayAccount(tx);
      const transferGroupId = randomUUID();
      const desc = `تسویه اسنپ‌پی - ${chosen.length.toLocaleString('fa-IR')} فروش`;
      if (received > 0) {
        await tx.transaction.create({
          data: {
            type: 'TRANSFER',
            amount: new Prisma.Decimal(received),
            amountInToman: new Prisma.Decimal(received),
            currency: 'TOMAN',
            rateSnapshot: 1,
            accountId: snappAccountId,
            category: TRANSFER_CATEGORY,
            description: `${OUT_PREFIX} ${desc}`,
            date: when.date,
            transferGroupId,
            clientRequestId: requestId ?? undefined,
          },
        });
        await tx.transaction.create({
          data: {
            type: 'TRANSFER',
            amount: new Prisma.Decimal(received),
            amountInToman: new Prisma.Decimal(received),
            currency: 'TOMAN',
            rateSnapshot: 1,
            accountId: account.id,
            category: TRANSFER_CATEGORY,
            description: `${IN_PREFIX} ${desc}`,
            date: when.date,
            transferGroupId,
            receiptUrl: receiptUrl || undefined,
          },
        });
        await tx.account.update({ where: { id: snappAccountId }, data: { balance: { decrement: received } } });
        await tx.account.update({ where: { id: account.id }, data: { balance: { increment: received } } });
      }

      // What came in short (an expense) or over (an income) of the sales and refunds it paid.
      const difference = received - expected;
      let differenceTransactionId: string | null = null;
      if (Math.abs(difference) > 0.5) {
        const row = await tx.transaction.create({
          data: {
            type: difference < 0 ? 'EXPENSE' : 'INCOME',
            amount: new Prisma.Decimal(Math.abs(difference)),
            amountInToman: new Prisma.Decimal(Math.abs(difference)),
            currency: 'TOMAN',
            rateSnapshot: 1,
            accountId: snappAccountId,
            category: SNAPPPAY_SETTLEMENT_DIFF_CATEGORY,
            description: `${difference < 0 ? 'کسری' : 'اضافه'} واریز اسنپ‌پی نسبت به مبلغ مورد انتظار (${fmt(expected)} تومان)`,
            date: when.date,
            // A deposit of 0 has no transfer leg to carry the requestId.
            clientRequestId: received > 0 ? undefined : requestId ?? undefined,
          },
        });
        differenceTransactionId = row.id;
        await tx.account.update({
          where: { id: snappAccountId },
          data: { balance: { increment: new Prisma.Decimal(difference) } },
        });
      }

      const settlement = await tx.snappPaySettlement.create({
        data: {
          accountId: account.id,
          date: when.date,
          expectedAmount: new Prisma.Decimal(expected),
          receivedAmount: new Prisma.Decimal(received),
          adjustmentAmount: new Prisma.Decimal(adjustmentAmount),
          transferGroupId,
          differenceTransactionId,
          adjustments: adjustments.map((row) => ({ saleId: row.saleId, change: row.change })),
          receiptUrl: receiptUrl || null,
          note,
          createdById: session?.user?.id ?? null,
        },
      });
      for (const sale of chosen) {
        await tx.snappPaySale.update({
          where: { id: sale.saleId },
          data: { settlementId: settlement.id, settledNet: new Prisma.Decimal(sale.net) },
        });
      }
      for (const row of adjustments) {
        await tx.snappPaySale.update({
          where: { id: row.saleId },
          data: { settledNet: { increment: new Prisma.Decimal(row.change) } },
        });
      }
      return { duplicate: false as const, expected, difference };
    });
    if (outcome.duplicate) return { success: true, message: DUPLICATE_REQUEST_MESSAGE };
    await logActivity(
      session?.user?.id,
      'SNAPPPAY_SETTLEMENT',
      `تسویه اسنپ‌پی: ${fmt(received)} تومان واریز شد (مورد انتظار ${fmt(outcome.expected)})`,
    );
    revalidatePath('/dashboard/accounting/snapppay');
    revalidatePath('/dashboard/accounting');
    return {
      success: true,
      message:
        Math.abs(outcome.difference) > 0.5
          ? `تسویه ثبت شد. مغایرت ${fmt(Math.abs(outcome.difference))} تومان (${outcome.difference < 0 ? 'کسری' : 'اضافه'}) ثبت شد.`
          : 'تسویه اسنپ‌پی ثبت شد.',
    };
  } catch (error) {
    if (isDuplicateRequest(error)) return { success: true, message: DUPLICATE_REQUEST_MESSAGE };
    console.error('Error recording Snapp Pay settlement:', error);
    return { success: false, message: error instanceof Error ? error.message : 'خطا در ثبت تسویه اسنپ‌پی.' };
  }
}

/**
 * Undoes the latest Snapp Pay deposit, for an admin: its transfer and its
 * difference row go, and its sales are owed again. A deposit a bank check
 * confirmed stays (src/lib/bank-check-lock.ts).
 */
export async function undoSnappPaySettlement(settlementId: string): Promise<Result> {
  const denied = await checkPermission('finance.manage');
  if (denied) return denied;
  if ((await getCurrentRole()) !== 'ADMIN') {
    return { success: false, message: 'فقط مدیر سیستم می‌تواند تسویه را برگرداند.' };
  }
  try {
    await prisma.$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('snapppay-settlement'))`;
      const settlement = await tx.snappPaySettlement.findUnique({ where: { id: settlementId } });
      if (!settlement) throw new Error('تسویه یافت نشد.');
      const latest = await tx.snappPaySettlement.findFirst({ orderBy: [{ date: 'desc' }, { createdAt: 'desc' }] });
      if (latest?.id !== settlement.id) throw new Error('فقط آخرین تسویه را می‌توان برگرداند.');
      const rows = await tx.transaction.findMany({
        where: {
          OR: [
            { transferGroupId: settlement.transferGroupId },
            ...(settlement.differenceTransactionId ? [{ id: settlement.differenceTransactionId }] : []),
          ],
        },
      });
      const locked = await bankCheckLock(tx, rows.map((row: any) => row.id));
      if (locked) throw new Error(locked);
      for (const row of rows) {
        const incoming = row.type === 'INCOME' || (row.type === 'TRANSFER' && (row.description ?? '').startsWith(IN_PREFIX));
        await tx.account.update({
          where: { id: row.accountId },
          data: { balance: incoming ? { decrement: row.amount } : { increment: row.amount } },
        });
      }
      await tx.transaction.deleteMany({ where: { id: { in: rows.map((row: any) => row.id) } } });
      await tx.snappPaySale.updateMany({ where: { settlementId }, data: { settlementId: null, settledNet: null } });
      for (const row of (Array.isArray(settlement.adjustments) ? settlement.adjustments : []) as Array<{ saleId: string; change: number }>) {
        await tx.snappPaySale.update({ where: { id: row.saleId }, data: { settledNet: { decrement: new Prisma.Decimal(row.change) } } });
      }
      await tx.snappPaySettlement.delete({ where: { id: settlementId } });
    });
    const session = await auth();
    await logActivity(session?.user?.id, 'UNDO_SNAPPPAY_SETTLEMENT', 'برگرداندن آخرین تسویه اسنپ‌پی');
    revalidatePath('/dashboard/accounting/snapppay');
    return { success: true, message: 'تسویه برگردانده شد و فروش‌هایش دوباره در انتظار تسویه‌اند.' };
  } catch (error) {
    console.error('Error undoing Snapp Pay settlement:', error);
    return { success: false, message: error instanceof Error ? error.message : 'خطا در برگرداندن تسویه.' };
  }
}

/**
 * The total a sale was registered at in Snapp Pay, when the order says otherwise:
 * the cashier worked out the price before VAT as the Snapp Pay total less 10%
 * (35,000,000 → 31,500,000) instead of ÷ 1.1 (31,818,182), so the order's
 * price, its VAT and the commission are short of what Snapp Pay charged.
 *
 * The sale's amounts become those of `charged` at the sale's own rates
 * (snappPayAmountsForCharged): its rows on the Snapp Pay account are changed
 * in place, and the account's balance by the difference in the deposit. The
 * order's price moves with the share: its discount first; a rise beyond the
 * discount goes on the lines' unit prices (rounded up, the few Toman over back
 * to the discount). Only while Snapp Pay has not paid it out, and before any
 * return or exchange on the order. A Moadian invoice already sent is then out
 * of date, as after a return (src/actions/moadian.ts).
 */
export type SnappPayCorrection = {
  before: SnappPayAmounts;
  after: SnappPayAmounts;
  /** The order's price after its discount, before and after. */
  priceBefore: number;
  priceAfter: number;
};

export async function correctSnappPayCharged(orderId: string, charged: number): Promise<Result & { correction?: SnappPayCorrection }> {
  const denied = await checkPermission('finance.manage');
  if (denied) return denied;
  const total = Math.round(Number(charged));
  if (!(total > 0)) return { success: false, message: 'مبلغ ثبت‌شده در اسنپ‌پی را وارد کنید.' };
  try {
    const correction = await prisma.$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('snapppay-settlement'))`;
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: { snappPay: true, items: true, OrderReturn: { select: { id: true } }, OrderExchange: { select: { id: true } } },
      });
      const sale = order?.snappPay;
      if (!order || !sale) throw new Error('این سفارش پرداخت اسنپ‌پی ندارد.');
      if (order.status === 'CANCELLED') throw new Error('سفارش لغو شده است.');
      if (sale.settlementId || sale.settledNet !== null) {
        throw new Error('اسنپ‌پی این فروش را تسویه کرده است؛ اول آن تسویه را برگردانید.');
      }
      if (order.OrderReturn.length || order.OrderExchange.length) {
        throw new Error('این سفارش مرجوعی یا تعویض دارد؛ مبلغ اسنپ‌پی آن را نمی‌توان اینجا اصلاح کرد.');
      }

      const rates = {
        vatRate: Number(sale.vatRate),
        commissionRate: Number(sale.commissionRate),
        commissionVatRate: Number(sale.commissionVatRate),
        customerPaysFee: Number(sale.feeAmount) > 0,
      };
      const before: SnappPayAmounts = {
        base: Number(sale.baseAmount),
        fee: Number(sale.feeAmount),
        vat: Number(sale.vatAmount),
        charged: Number(sale.baseAmount) + Number(sale.feeAmount) + Number(sale.vatAmount),
        commission: Number(sale.commissionAmount),
        commissionVat: Number(sale.commissionVatAmount),
        net: 0,
      };
      before.net = before.charged - before.commission - before.commissionVat;
      const after = snappPayAmountsForCharged(total, rates)!;
      if (after.charged === before.charged && after.base === before.base) {
        throw new Error('این مبلغ همان است که ثبت شده.');
      }

      // The order's price moves with the share.
      const delta = after.base - before.base;
      const totalAmount = Number(order.totalAmount);
      let discount = Number(order.discount);
      const prices = new Map<string, number>();
      if (delta < 0) {
        discount += -delta;
        if (discount > totalAmount) throw new Error('این مبلغ از کل قیمت سفارش کمتر می‌شود.');
      } else {
        const fromDiscount = Math.min(discount, delta);
        discount -= fromDiscount;
        let rest = delta - fromDiscount;
        if (rest > 0) {
          const lines = order.items.filter((item: any) => item.quantity > 0);
          const weights = lines.map((item: any) => Number(item.price) * item.quantity || item.quantity);
          const sum = weights.reduce((a: number, b: number) => a + b, 0);
          const need = rest;
          let left = need;
          lines.forEach((item: any, i: number) => {
            const share = i === lines.length - 1 ? left : Math.round((need * weights[i]) / sum);
            left -= share;
            const perUnit = Math.ceil(share / item.quantity);
            prices.set(item.id, Number(item.price) + perUnit);
            rest -= perUnit * item.quantity;
          });
          // Rounded up: what the lines rose beyond the share goes back as discount.
          discount += -rest;
        }
      }
      const newTotal =
        totalAmount + order.items.reduce((sum: number, item: any) => sum + ((prices.get(item.id) ?? Number(item.price)) - Number(item.price)) * item.quantity, 0);

      // The sale's rows on the Snapp Pay account, changed in place.
      const accountId = await ensureSnappPayAccount(tx);
      const rows = await tx.transaction.findMany({ where: { orderId, accountId } });
      const locked = await bankCheckLock(tx, rows.map((row: any) => row.id));
      if (locked) throw new Error(locked);
      const targets: Array<{ type: string; category: string; amount: number; description: string }> = [
        { type: 'INCOME', category: 'Sales', amount: after.base, description: '' },
        { type: 'INCOME', category: SNAPPPAY_FEE_INCOME_CATEGORY, amount: after.fee, description: `کارمزد اسنپ‌پی دریافتی از مشتری - سفارش #${order.number}` },
        { type: 'INCOME', category: SALES_VAT_CATEGORY, amount: after.vat, description: `مالیات بر ارزش افزوده فروش اسنپ‌پی - سفارش #${order.number}` },
        { type: 'EXPENSE', category: SNAPPPAY_COMMISSION_CATEGORY, amount: after.commission, description: `کمیسیون اسنپ‌پی - سفارش #${order.number}` },
        { type: 'EXPENSE', category: INPUT_VAT_CATEGORY, amount: after.commissionVat, description: `مالیات بر ارزش افزوده کمیسیون اسنپ‌پی - سفارش #${order.number}` },
      ];
      const saleRow = rows.find((row: any) => row.type === 'INCOME' && row.category === 'Sales');
      if (!saleRow) throw new Error('ردیف فروش اسنپ‌پی این سفارش یافت نشد.');
      for (const target of targets) {
        const matching = rows.filter((row: any) => row.type === target.type && row.category === target.category);
        if (matching.length > 1) throw new Error('ردیف‌های اسنپ‌پی این سفارش بیش از انتظار است؛ با پشتیبانی بررسی کنید.');
        const [row] = matching;
        if (row && target.amount > 0) {
          await tx.transaction.update({
            where: { id: row.id },
            data: { amount: new Prisma.Decimal(target.amount), amountInToman: new Prisma.Decimal(target.amount) },
          });
        } else if (row) {
          await tx.transaction.delete({ where: { id: row.id } });
        } else if (target.amount > 0) {
          await tx.transaction.create({
            data: {
              type: target.type,
              amount: new Prisma.Decimal(target.amount),
              amountInToman: new Prisma.Decimal(target.amount),
              currency: 'TOMAN',
              rateSnapshot: 1,
              accountId,
              category: target.category,
              description: target.description,
              orderId,
              customerId: order.customerId ?? undefined,
              date: saleRow.date,
            },
          });
        }
      }
      if (after.net !== before.net) {
        await tx.account.update({ where: { id: accountId }, data: { balance: { increment: new Prisma.Decimal(after.net - before.net) } } });
      }

      await tx.snappPaySale.update({
        where: { id: sale.id },
        data: {
          baseAmount: after.base,
          feeAmount: after.fee,
          vatAmount: after.vat,
          commissionAmount: after.commission,
          commissionVatAmount: after.commissionVat,
        },
      });
      for (const [id, price] of prices) {
        await tx.orderItem.update({ where: { id }, data: { price: new Prisma.Decimal(price) } });
      }
      await tx.order.update({
        where: { id: orderId },
        data: {
          totalAmount: new Prisma.Decimal(newTotal),
          discount: new Prisma.Decimal(discount),
          paidAmount: { increment: new Prisma.Decimal(delta) },
        },
      });
      // An invoice already issued follows the order.
      await syncInvoiceWithOrder(orderId, tx);
      return {
        before,
        after,
        priceBefore: totalAmount - Number(order.discount),
        priceAfter: newTotal - discount,
        number: order.number as number,
      };
    });
    const session = await auth();
    await logActivity(
      session?.user?.id,
      'CORRECT_SNAPPPAY_AMOUNT',
      `اصلاح مبلغ اسنپ‌پی سفارش #${correction.number}: ${fmt(correction.before.charged)} → ${fmt(correction.after.charged)} تومان (قیمت ${fmt(correction.priceBefore)} → ${fmt(correction.priceAfter)})`,
    );
    revalidatePath('/dashboard/sales');
    revalidatePath(`/dashboard/sales/history/${orderId}`);
    revalidatePath('/dashboard/accounting/snapppay');
    const { number: _number, ...result } = correction;
    return {
      success: true,
      message: `مبلغ اسنپ‌پی سفارش #${correction.number} اصلاح شد: قیمت ${fmt(correction.priceAfter)} + مالیات ${fmt(correction.after.vat)} = ${fmt(correction.after.charged)} تومان.`,
      correction: result,
    };
  } catch (error) {
    console.error('Error correcting a Snapp Pay amount:', error);
    return { success: false, message: error instanceof Error ? error.message : 'خطا در اصلاح مبلغ اسنپ‌پی.' };
  }
}

/**
 * Books the unsettled sales' commission again at the settings' rates, when
 * Snapp Pay's deposit shows it deducts at other rates than they were booked
 * at. What it charged, the order's price and the sale's VAT stay; the
 * commission row and its VAT row move by the difference, and so does what
 * Snapp Pay owes. Settled sales keep the rates of their deposit.
 */
export async function applySnappPayRates(): Promise<Result> {
  const denied = await checkPermission('finance.manage');
  if (denied) return denied;
  try {
    const rates = readSnappPaySettings(await readSystemSetting(SNAPPPAY_SETTINGS_KEY));
    const done = await prisma.$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('snapppay-settlement'))`;
      const where = { settlementId: null, settledNet: null, order: { status: { not: 'CANCELLED' } } };
      // Each order held, so a return cannot change its sale meanwhile; then read as it is.
      const ids = (await tx.snappPaySale.findMany({ where, select: { orderId: true } })).map((sale: any) => sale.orderId as string).sort();
      for (const id of ids) await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`;
      const sales = (await tx.snappPaySale.findMany({ where: { ...where, orderId: { in: ids } }, include: { order: { select: { number: true, customerId: true } } } }))
        .map((sale: any) => ({ sale, view: snappPayView(sale) }))
        .filter(({ view }: { view: SaleView }) => differsFrom(rates, view));
      if (sales.length === 0) throw new Error('همهٔ فروش‌های تسویه‌نشده با نرخ تنظیمات ثبت شده‌اند.');

      const accountId = await ensureSnappPayAccount(tx);
      let change = 0;
      for (const { sale, view } of sales) {
        const after = atRates(rates, view);
        const rows = await tx.transaction.findMany({
          where: { orderId: sale.orderId, accountId, type: 'EXPENSE', category: { in: [SNAPPPAY_COMMISSION_CATEGORY, INPUT_VAT_CATEGORY] } },
        });
        const locked = await bankCheckLock(tx, rows.map((row: any) => row.id));
        if (locked) throw new Error(locked);
        for (const [category, delta] of [
          [SNAPPPAY_COMMISSION_CATEGORY, after.commission - view.commissionAmount],
          [INPUT_VAT_CATEGORY, after.commissionVat - view.commissionVatAmount],
        ] as Array<[string, number]>) {
          if (delta === 0) continue;
          const matching = rows.filter((row: any) => row.category === category);
          if (matching.length > 1) throw new Error(`ردیف‌های اسنپ‌پی سفارش #${sale.order.number} بیش از انتظار است؛ با پشتیبانی بررسی کنید.`);
          const [row] = matching;
          const amount = Number(row?.amount ?? 0) + delta;
          if (amount < 0) throw new Error(`ردیف کمیسیون سفارش #${sale.order.number} با این نرخ منفی می‌شود.`);
          const money = { amount: new Prisma.Decimal(amount), amountInToman: new Prisma.Decimal(amount) };
          if (row && amount > 0) await tx.transaction.update({ where: { id: row.id }, data: money });
          else if (row) await tx.transaction.delete({ where: { id: row.id } });
          else {
            const saleRow = await tx.transaction.findFirstOrThrow({ where: { orderId: sale.orderId, accountId, type: 'INCOME', category: 'Sales' } });
            const label = category === INPUT_VAT_CATEGORY ? 'مالیات بر ارزش افزوده کمیسیون اسنپ‌پی' : 'کمیسیون اسنپ‌پی';
            await tx.transaction.create({
              data: {
                ...money,
                type: 'EXPENSE',
                currency: 'TOMAN',
                rateSnapshot: 1,
                accountId,
                category,
                description: `${label} - ${snappPayRef(sale.order.number, sale.trackingCode)}`,
                orderId: sale.orderId,
                customerId: sale.order.customerId ?? undefined,
                date: saleRow.date,
              },
            });
          }
        }
        change += after.net - view.netAmount;
        await tx.snappPaySale.update({
          where: { id: sale.id },
          data: {
            commissionRate: rates.commissionRate,
            commissionVatRate: rates.commissionVatRate,
            commissionAmount: after.commission,
            commissionVatAmount: after.commissionVat,
          },
        });
      }
      if (change !== 0) await tx.account.update({ where: { id: accountId }, data: { balance: { increment: new Prisma.Decimal(change) } } });
      return { change, orders: sales.map(({ sale }: any) => ({ id: sale.orderId as string, number: sale.order.number as number })) };
    });
    const session = await auth();
    const signed = `${done.change < 0 ? '−' : '+'}${fmt(Math.abs(done.change))}`;
    await logActivity(
      session?.user?.id,
      'APPLY_SNAPPPAY_RATES',
      `کمیسیون ${rates.commissionRate}٪ و مالیات آن ${rates.commissionVatRate}٪ برای سفارش‌های ${done.orders.map((order: { number: number }) => `#${order.number}`).join('، ')}: طلب ${signed} تومان`,
    );
    for (const order of done.orders) revalidatePath(`/dashboard/sales/history/${order.id}`);
    revalidatePath('/dashboard/accounting/snapppay');
    return { success: true, message: `کمیسیون ${done.orders.length.toLocaleString('fa-IR')} فروش دوباره حساب شد؛ طلب از اسنپ‌پی ${signed} تومان تغییر کرد.` };
  } catch (error) {
    console.error('Error applying the Snapp Pay rates:', error);
    return { success: false, message: error instanceof Error ? error.message : 'خطا در محاسبهٔ دوبارهٔ کمیسیون.' };
  }
}

/**
 * Sets the Snapp Pay tracking code of a sale typed wrong at the till, or clears
 * it when `code` is empty, and names the new one in the sale's ledger rows. No
 * money moves, so it works after a settlement or a return too. A code another
 * standing order has is refused: one Snapp Pay payment is one sale.
 */
export async function updateSnappPayTrackingCode(orderId: string, code: string): Promise<Result> {
  const denied = await checkPermission('finance.manage');
  if (denied) return denied;
  const next = toLatinDigits(String(code ?? '')).trim() || null;
  if (next && next.length > 64) return { success: false, message: 'کد پیگیری بیش از ۶۴ نویسه است.' };
  try {
    const { number, before } = await prisma.$transaction(async (tx: any) => {
      // One at a time, so two orders cannot take the same code together.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('snapppay-tracking-code'))`;
      const order = await tx.order.findUnique({ where: { id: orderId }, select: { number: true, snappPay: { select: { id: true, trackingCode: true } } } });
      if (!order?.snappPay) throw new Error('این سفارش پرداخت اسنپ‌پی ندارد.');
      const before = (order.snappPay.trackingCode as string | null) || null;
      if (next === before) throw new Error('این کد همان است که ثبت شده.');
      if (next) {
        const other = await tx.snappPaySale.findFirst({
          where: { trackingCode: next, orderId: { not: orderId }, order: { status: { not: 'CANCELLED' } } },
          select: { order: { select: { number: true } } },
        });
        if (other) throw new Error(`این کد پیگیری برای سفارش #${other.order.number} ثبت شده است.`);
      }
      await tx.snappPaySale.update({ where: { id: order.snappPay.id }, data: { trackingCode: next } });
      const from = snappPayRef(order.number, before);
      const to = snappPayRef(order.number, next);
      const accountId = await ensureSnappPayAccount(tx);
      const rows = await tx.transaction.findMany({ where: { orderId, accountId, description: { contains: from } }, select: { id: true, description: true } });
      for (const row of rows) {
        await tx.transaction.update({ where: { id: row.id }, data: { description: row.description.replace(from, () => to) } });
      }
      return { number: order.number as number, before };
    });
    const session = await auth();
    await logActivity(session?.user?.id, 'UPDATE_SNAPPPAY_TRACKING_CODE', `کد پیگیری اسنپ‌پی سفارش #${number}: ${before ?? '—'} → ${next ?? '—'}`);
    revalidatePath(`/dashboard/sales/history/${orderId}`);
    revalidatePath('/dashboard/accounting/snapppay');
    return { success: true, message: next ? `کد پیگیری سفارش #${number} به ${next} تغییر کرد.` : `کد پیگیری سفارش #${number} پاک شد.` };
  } catch (error) {
    console.error('Error updating a Snapp Pay tracking code:', error);
    return { success: false, message: error instanceof Error ? error.message : 'خطا در ویرایش کد پیگیری.' };
  }
}

/**
 * VAT on Snapp Pay sales by Persian month, for entering in سامانه مودیان:
 * each sale's invoice (price, VAT, total), and the VAT Snapp Pay charged on
 * its commission (a credit). Returns and cancels are taken off.
 */
export type SnappPayVatRow = {
  orderId: string;
  orderNumber: number;
  date: Date;
  customerName: string | null;
  customerPhone: string | null;
  customerTaxId: string | null;
  trackingCode: string | null;
  /** The invoice's price before VAT: the Snapp Pay share and the fee passed on with it. */
  base: number;
  vatRate: number;
  vat: number;
  charged: number;
  commission: number;
  commissionVat: number;
};

export type SnappPayVatReport = {
  months: string[];
  month: string;
  rows: SnappPayVatRow[];
  totals: { base: number; vat: number; charged: number; commission: number; commissionVat: number; vatDue: number };
};

export async function getSnappPayVatReport(month?: string): Promise<SnappPayVatReport> {
  await requirePermission('finance.view');
  const sales = await prisma.snappPaySale.findMany({
    include: { order: { select: { id: true, number: true, createdAt: true, status: true, customer: { select: { name: true, phone: true, taxId: true } } } } },
    orderBy: { createdAt: 'asc' },
  });
  const live = sales.filter((sale: any) => sale.order.status !== 'CANCELLED');
  const months = Array.from(new Set<string>(live.map((sale: any) => jalaliMonthKey(sale.order.createdAt)))).sort().reverse();
  const chosen = month && months.includes(month) ? month : months[0] ?? jalaliMonthKey(new Date());
  const rows: SnappPayVatRow[] = live
    .filter((sale: any) => jalaliMonthKey(sale.order.createdAt) === chosen)
    .map((sale: any) => {
      const view = snappPayView(sale);
      return {
        orderId: sale.orderId,
        orderNumber: sale.order.number,
        date: sale.order.createdAt,
        customerName: sale.order.customer?.name ?? null,
        customerPhone: sale.order.customer?.phone ?? null,
        customerTaxId: sale.order.customer?.taxId ?? null,
        trackingCode: view.trackingCode,
        base: view.baseAmount + view.feeAmount,
        vatRate: view.vatRate,
        vat: view.vatAmount,
        charged: view.chargedAmount,
        commission: view.commissionAmount,
        commissionVat: view.commissionVatAmount,
      };
    });
  const sum = (key: 'base' | 'vat' | 'charged' | 'commission' | 'commissionVat') =>
    rows.reduce((total: number, row: any) => total + row[key], 0);
  return {
    months,
    month: chosen,
    rows,
    totals: {
      base: sum('base'),
      vat: sum('vat'),
      charged: sum('charged'),
      commission: sum('commission'),
      commissionVat: sum('commissionVat'),
      /** VAT owed on these sales less the VAT credit on Snapp Pay's commission. */
      vatDue: sum('vat') - sum('commissionVat'),
    },
  };
}
