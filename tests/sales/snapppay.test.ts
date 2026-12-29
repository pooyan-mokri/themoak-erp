import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { prisma, resetDatabase, form } from '../helpers/db';
import { beforeQuery } from '../helpers/hooks';
import { setTestRole } from '../stubs/auth';
import { cancelOrder, createOrder, getOrder } from '@/actions/sales';
import { returnOrderItem } from '@/actions/order-return';
import { createInvoiceFromOrder } from '@/actions/invoice';
import { getProfitAndLoss } from '@/actions/reporting';
import { getBalanceSheet } from '@/actions/reports';
import {
  applySnappPayRates,
  correctSnappPayCharged,
  updateSnappPayTrackingCode,
  getSnappPayOverview,
  getSnappPayVatReport,
  recordSnappPaySettlement,
  saveSnappPaySettings,
  undoSnappPaySettlement,
} from '@/actions/snapppay';
import { SNAPPPAY_DEFAULTS, expectedPayoutDate, readSnappPaySettings, snappPayAmounts, snappPayAmountsForCharged } from '@/lib/snapppay';
import { DUPLICATE_REQUEST_MESSAGE } from '@/lib/request-id';
import { loadInvoiceData } from '@/lib/invoice-data';
import { assertInvariants, balanceOf, openAccount, stockIn } from './world';

console.error = () => {};

const PRICE = 10_000_000;
const COST = 4_000_000;
// 10,000,000 + 10% VAT = 11,000,000 charged; 11% commission 1,210,000; its 10% VAT 121,000.
const NET = 9_669_000;
/** The default: the store bears Snapp Pay's deductions; the customer paying them is an option, tested below. */
const STORE_BEARS = { ...SNAPPPAY_DEFAULTS, commissionRate: 11 };

beforeEach(async () => {
  beforeQuery.fn = null;
  setTestRole('ADMIN');
  await resetDatabase();
});
after(() => prisma.$disconnect());

async function shop(enabled = true, rates: Partial<typeof SNAPPPAY_DEFAULTS> = STORE_BEARS) {
  const store = await prisma.warehouse.create({ data: { name: 'مشاهیر' } });
  const frame = await prisma.product.create({ data: { name: 'PANJ - Blue', sku: 'PANJ/BLUE', costPrice: COST, sellPrice: PRICE } });
  await stockIn(frame.id, store.id, 10);
  const customer = await prisma.customer.create({ data: { name: 'سارا' } });
  const saman = await openAccount('بانک سامان');
  const till = await openAccount('صندوق', { type: 'CASH' });
  const saved = await saveSnappPaySettings({ ...SNAPPPAY_DEFAULTS, ...rates, enabled, settlementAccountId: saman.id });
  assert.equal(saved.success, true, saved.message);
  return { store, frame, customer, saman, till };
}
type Shop = Awaited<ReturnType<typeof shop>>;

function sell(s: Shop, quantity: number, snappPayAmount: number, extra: Partial<Parameters<typeof createOrder>[0]> = {}) {
  return createOrder({
    customerId: s.customer.id,
    items: [{ productId: s.frame.id, quantity, price: PRICE }],
    paymentMethod: 'CASH',
    accountId: s.till.id,
    totalAmount: PRICE * quantity,
    warehouseId: s.store.id,
    snappPayAmount,
    snappPayTrackingCode: 'SP-123',
    saleDate: '2026-12-03T08:00:00.000Z', // 1405/09/12
    ...extra,
  });
}

const snappAccount = () => prisma.account.findFirstOrThrow({ where: { type: 'SNAPPPAY' } });

test('by default the store bears the deductions: the customer pays the price and the VAT, nothing more', () => {
  assert.equal(SNAPPPAY_DEFAULTS.customerPaysFee, false);
  // Settings saved before the option existed, or without it, are the store bearing them.
  assert.equal(readSnappPaySettings({ enabled: true }).customerPaysFee, false);
  assert.equal(readSnappPaySettings({ customerPaysFee: true }).customerPaysFee, true);
  const a = snappPayAmounts(28_000_000, STORE_BEARS);
  assert.equal(a.fee, 0);
  assert.equal(a.vat, 2_800_000);
  assert.equal(a.charged, 30_800_000);
});

test('the amounts: VAT on top, commission on what was charged, VAT on the commission', () => {
  assert.deepEqual(snappPayAmounts(PRICE, STORE_BEARS), {
    base: PRICE,
    fee: 0,
    vat: 1_000_000,
    charged: 11_000_000,
    commission: 1_210_000,
    commissionVat: 121_000,
    net: NET,
  });
});

test('the deposit is due on the settlement day of the next Persian month', () => {
  // 1405/09/12 → 1405/10/05; 1405/12/20 → 1406/01/05; day 31 of a 30-day month is its last day.
  const fmt = (date: Date) => date.toLocaleDateString('fa-IR-u-nu-latn', { timeZone: 'Asia/Tehran' });
  assert.equal(fmt(expectedPayoutDate(new Date('2026-12-03T08:00:00Z'), 5)), '1405/10/5');
  assert.equal(fmt(expectedPayoutDate(new Date('2027-03-11T08:00:00Z'), 5)), '1406/1/5');
  assert.equal(fmt(expectedPayoutDate(new Date('2026-12-03T08:00:00Z'), 29)), '1405/10/29');
});

test('a Snapp Pay sale is refused while Snapp Pay is off in the settings', async () => {
  const s = await shop(false);
  const result = await sell(s, 1, PRICE);
  assert.equal(result.success, false);
  assert.equal(await prisma.order.count(), 0);
});

test('a sale paid with Snapp Pay: paid for the customer, owed by Snapp Pay net of commission, VAT out of profit', async () => {
  const s = await shop();
  const result = await sell(s, 1, PRICE);
  assert.equal(result.success, true, result.message);

  const order = await prisma.order.findFirstOrThrow({ include: { snappPay: true } });
  assert.equal(order.paymentStatus, 'PAID');
  assert.equal(Number(order.paidAmount), PRICE);
  assert.equal(order.snappPay?.trackingCode, 'SP-123');
  assert.equal(Number(order.snappPay?.vatAmount), 1_000_000);
  assert.equal(Number(order.snappPay?.commissionAmount), 1_210_000);
  assert.equal(Number(order.snappPay?.commissionVatAmount), 121_000);

  // Nothing in the till; Snapp Pay owes the net.
  assert.equal(await balanceOf(s.till.id), 0);
  assert.equal(Number((await snappAccount()).balance), NET);

  // Profit: the sale's price less the commission and the goods' cost; VAT is neither.
  const pl = await getProfitAndLoss();
  assert.equal(pl.totalIncome, PRICE);
  assert.equal(pl.totalExpense, 1_210_000 + COST);

  // The balance sheet: Snapp Pay's debt is a receivable, not cash; the VAT less its credit is owed.
  const sheet = await getBalanceSheet(new Date());
  assert.equal(sheet.assets.cash, 0);
  assert.equal(sheet.assets.snappPayReceivable, NET);
  assert.equal(sheet.liabilities.vatPayable, 1_000_000 - 121_000);
  assert.equal(sheet.assets.accountsReceivable, 0);

  const view = await getOrder(order.id);
  assert.equal(view?.snappPay?.chargedAmount, 11_000_000);
  assert.equal(view?.snappPay?.installments, 4);
  assert.deepEqual(view?.received.map((row: any) => row.amountInToman), [PRICE]);
  await assertInvariants();
});

test('part in cash, part with Snapp Pay', async () => {
  const s = await shop();
  const result = await sell(s, 1, 6_000_000, { paidAmount: 4_000_000 });
  assert.equal(result.success, true, result.message);
  const order = await prisma.order.findFirstOrThrow();
  assert.equal(order.paymentStatus, 'PAID');
  assert.equal(await balanceOf(s.till.id), 4_000_000);
  assert.equal(Number((await snappAccount()).balance), snappPayAmounts(6_000_000, STORE_BEARS).net);
  await assertInvariants();
});

test('more than the price, cash and Snapp Pay together, is refused', async () => {
  const s = await shop();
  const result = await sell(s, 1, 6_000_000, { paidAmount: 5_000_000 });
  assert.equal(result.success, false);
  assert.equal(await prisma.transaction.count({ where: { orderId: { not: null } } }), 0);
});

test('a return comes off what Snapp Pay owes, with its share of VAT and commission', async () => {
  const s = await shop();
  await sell(s, 2, 2 * PRICE);
  const order = await prisma.order.findFirstOrThrow({ include: { items: true } });
  const result = await returnOrderItem(
    null,
    form({ orderId: order.id, orderItemId: order.items[0].id, quantity: '1', accountId: s.till.id, warehouseId: s.store.id }),
  );
  assert.equal(result.success, true, result.message);
  assert.equal(await balanceOf(s.till.id), 0);
  assert.equal(Number((await snappAccount()).balance), NET);
  const sale = await prisma.snappPaySale.findFirstOrThrow();
  assert.equal(Number(sale.baseAmount), PRICE);
  assert.equal(Number(sale.vatAmount), 1_000_000);
  const sheet = await getBalanceSheet(new Date());
  assert.equal(sheet.liabilities.vatPayable, 1_000_000 - 121_000);
  const pl = await getProfitAndLoss();
  // Revenue 20M less the 10M refunded (a return is an expense row, as at the till); commission back to 1.21M.
  assert.equal(pl.totalIncome, 2 * PRICE);
  assert.equal(pl.totalExpense, PRICE + 1_210_000 + COST);
  await assertInvariants();
});

test('a salesperson can cancel a Snapp Pay sale: its rows go and Snapp Pay owes nothing', async () => {
  const s = await shop();
  await sell(s, 1, PRICE);
  const order = await prisma.order.findFirstOrThrow();
  setTestRole('SALES');
  const result = await cancelOrder(order.id);
  assert.equal(result.success, true, result.message);
  assert.equal(Number((await snappAccount()).balance), 0);
  assert.equal(await prisma.transaction.count({ where: { orderId: order.id, category: { not: 'COGS' } } }), 0);
  setTestRole('ADMIN');
  assert.deepEqual((await getSnappPayOverview()).pending, []);
  await assertInvariants();
});

test('a deposit that matches moves the money to Saman and settles the sales', async () => {
  const s = await shop();
  await sell(s, 1, PRICE);
  await sell(s, 1, PRICE, { requestId: '6e1f3c2a-1b2c-4d5e-8f90-1234567890ab' });
  const overview = await getSnappPayOverview();
  assert.equal(overview.pending.length, 2);
  assert.equal(overview.balance, 2 * NET);

  const deposit = {
    saleIds: overview.pending.map((sale) => sale.saleId),
    accountId: s.saman.id,
    receivedAmount: 2 * NET,
    expectedAmount: 2 * NET,
    date: '2026-12-26T08:00:00.000Z',
    requestId: '7e1f3c2a-1b2c-4d5e-8f90-1234567890ab',
  };
  const result = await recordSnappPaySettlement(deposit);
  assert.equal(result.success, true, result.message);
  assert.equal(await balanceOf(s.saman.id), 2 * NET);
  assert.equal(Number((await snappAccount()).balance), 0);
  assert.equal((await getSnappPayOverview()).pending.length, 0);
  // The same submission again is booked once.
  assert.equal((await recordSnappPaySettlement(deposit)).message, DUPLICATE_REQUEST_MESSAGE);
  assert.equal(await balanceOf(s.saman.id), 2 * NET);
  // A transfer: profit unchanged.
  assert.equal((await getProfitAndLoss()).totalIncome, 2 * PRICE);
  await assertInvariants();
});

test('a deposit short of what was expected books the difference', async () => {
  const s = await shop();
  await sell(s, 1, PRICE);
  const [sale] = (await getSnappPayOverview()).pending;
  const result = await recordSnappPaySettlement({
    saleIds: [sale.saleId],
    accountId: s.saman.id,
    receivedAmount: NET - 1_000,
    expectedAmount: NET,
  });
  assert.equal(result.success, true, result.message);
  assert.equal(await balanceOf(s.saman.id), NET - 1_000);
  assert.equal(Number((await snappAccount()).balance), 0);
  const pl = await getProfitAndLoss();
  assert.equal(pl.totalExpense, 1_210_000 + COST + 1_000);
  await assertInvariants();
});

test('a stale expected amount is refused', async () => {
  const s = await shop();
  await sell(s, 1, PRICE);
  const [sale] = (await getSnappPayOverview()).pending;
  const result = await recordSnappPaySettlement({ saleIds: [sale.saleId], accountId: s.saman.id, receivedAmount: NET, expectedAmount: NET + 5 });
  assert.equal(result.success, false);
  assert.equal(await balanceOf(s.saman.id), 0);
});

test('a refund on a sale already deposited comes off the next deposit', async () => {
  const s = await shop();
  await sell(s, 2, 2 * PRICE);
  const [first] = (await getSnappPayOverview()).pending;
  await recordSnappPaySettlement({ saleIds: [first.saleId], accountId: s.saman.id, receivedAmount: 2 * NET, expectedAmount: 2 * NET });

  const order = await prisma.order.findFirstOrThrow({ include: { items: true } });
  await returnOrderItem(
    null,
    form({ orderId: order.id, orderItemId: order.items[0].id, quantity: '1', accountId: s.till.id, warehouseId: s.store.id }),
  );
  await sell(s, 1, PRICE);
  const overview = await getSnappPayOverview();
  assert.equal(overview.adjustments.length, 1);
  assert.equal(overview.adjustments[0].change, -NET);
  assert.equal(overview.pending.length, 1);
  // The Snapp Pay account owes the new sale less the refund: 0.
  assert.equal(overview.balance, 0);

  const result = await recordSnappPaySettlement({
    saleIds: [overview.pending[0].saleId],
    accountId: s.saman.id,
    receivedAmount: 0,
    expectedAmount: 0,
  });
  assert.equal(result.success, true, result.message);
  const after = await getSnappPayOverview();
  assert.equal(after.adjustments.length, 0);
  assert.equal(after.pending.length, 0);
  await assertInvariants();
});

test('an admin can undo the latest deposit; its sales are owed again', async () => {
  const s = await shop();
  await sell(s, 1, PRICE);
  const [sale] = (await getSnappPayOverview()).pending;
  await recordSnappPaySettlement({ saleIds: [sale.saleId], accountId: s.saman.id, receivedAmount: NET - 500, expectedAmount: NET });
  const [settlement] = (await getSnappPayOverview()).settlements;
  setTestRole('ACCOUNTANT');
  assert.equal((await undoSnappPaySettlement(settlement.id)).success, false);
  setTestRole('ADMIN');
  const result = await undoSnappPaySettlement(settlement.id);
  assert.equal(result.success, true, result.message);
  assert.equal(await balanceOf(s.saman.id), 0);
  assert.equal(Number((await snappAccount()).balance), NET);
  assert.equal((await getSnappPayOverview()).pending.length, 1);
  await assertInvariants();
});

test('the VAT report lists the month’s Snapp Pay invoices for سامانه مودیان', async () => {
  const s = await shop();
  await sell(s, 1, PRICE);
  await sell(s, 1, 6_000_000, { paidAmount: 4_000_000 });
  const report = await getSnappPayVatReport();
  assert.equal(report.month, '1405/09');
  assert.equal(report.rows.length, 2);
  assert.equal(report.totals.vat, 1_600_000);
  assert.equal(report.totals.charged, 17_600_000);
  assert.equal(report.totals.vatDue, 1_600_000 - 121_000 - 72_600);
});

test('settings: only an admin saves them, and enabling needs a Saman (bank) account', async () => {
  const s = await shop();
  setTestRole('SALES');
  assert.equal((await saveSnappPaySettings({ ...SNAPPPAY_DEFAULTS, enabled: true, settlementAccountId: s.saman.id })).success, false);
  setTestRole('ADMIN');
  assert.equal((await saveSnappPaySettings({ ...SNAPPPAY_DEFAULTS, enabled: true, settlementAccountId: null })).success, false);
  assert.equal((await saveSnappPaySettings({ ...SNAPPPAY_DEFAULTS, enabled: true, settlementAccountId: s.till.id })).success, false);
  assert.equal((await saveSnappPaySettings({ ...SNAPPPAY_DEFAULTS, commissionRate: 150, settlementAccountId: s.saman.id })).success, false);
});

// ------------------------------------------------------------ the option: the customer pays Snapp Pay's deductions

const CUSTOMER_PAYS = { ...STORE_BEARS, customerPaysFee: true };
// 10,000,000 → 11,535,356 before VAT (fee 1,535,356), VAT 1,153,536, 12,688,892 charged;
// commission 1,395,778 and its VAT 139,578 → Snapp Pay deposits 11,153,536 = the price + the VAT we owe.
const FEE = 1_535_356;
const FEE_VAT = 1_153_536;
const FEE_NET = 11_153_536;

test('the customer pays the deductions: the deposit less the VAT is the price, to the Toman', () => {
  assert.equal(CUSTOMER_PAYS.customerPaysFee, true);
  // Snapp Pay's own example: 11% commission and 10% VAT on it come to 12.1% of what is charged.
  assert.deepEqual(snappPayAmounts(28_000_000, CUSTOMER_PAYS), {
    base: 28_000_000,
    fee: 4_298_997,
    vat: 3_229_900,
    charged: 35_528_897,
    commission: 3_908_179,
    commissionVat: 390_818,
    net: 31_229_900,
  });
  for (const base of [PRICE, 1_234_567, 999, 32, 87_654_321]) {
    const a = snappPayAmounts(base, CUSTOMER_PAYS);
    assert.equal(a.charged, base + a.fee + a.vat);
    // Never a Toman short; at most one over, from rounding.
    assert.ok(a.net - a.vat - base >= 0 && a.net - a.vat - base <= 1, `base ${base}`);
  }
  // A different VAT rate in the settings is used throughout.
  const nine = snappPayAmounts(PRICE, { ...CUSTOMER_PAYS, vatRate: 9 });
  assert.equal(nine.vat, Math.round((PRICE + nine.fee) * 0.09));
  assert.ok(nine.net - nine.vat - PRICE >= 0 && nine.net - nine.vat - PRICE <= 1);
});

test('a sale where the customer pays the deductions: the price is paid, the fee is income, the invoice adds fee and VAT', async () => {
  const s = await shop(true, CUSTOMER_PAYS);
  const result = await sell(s, 1, PRICE);
  assert.equal(result.success, true, result.message);

  const order = await prisma.order.findFirstOrThrow({ include: { snappPay: true } });
  assert.equal(order.paymentStatus, 'PAID');
  assert.equal(Number(order.paidAmount), PRICE);
  assert.equal(Number(order.snappPay?.baseAmount), PRICE);
  assert.equal(Number(order.snappPay?.feeAmount), FEE);
  assert.equal(Number(order.snappPay?.vatAmount), FEE_VAT);
  assert.equal(Number(order.snappPay?.commissionAmount), 1_395_778);
  assert.equal(Number(order.snappPay?.commissionVatAmount), 139_578);
  assert.equal(Number((await snappAccount()).balance), FEE_NET);

  // Profit: the price and the fee in, the commission and the goods out; VAT is neither.
  const pl = await getProfitAndLoss();
  assert.equal(pl.totalIncome, PRICE + FEE);
  assert.equal(pl.totalExpense, 1_395_778 + COST);
  const sheet = await getBalanceSheet(new Date());
  assert.equal(sheet.assets.snappPayReceivable, FEE_NET);
  assert.equal(sheet.liabilities.vatPayable, FEE_VAT - 139_578);
  assert.equal(sheet.assets.accountsReceivable, 0);

  const view = await getOrder(order.id);
  assert.equal(view?.snappPay?.feeAmount, FEE);
  assert.equal(view?.snappPay?.chargedAmount, PRICE + FEE + FEE_VAT);
  // The fee is not a payment toward the price.
  assert.deepEqual(view?.received.map((row: any) => row.amountInToman), [PRICE]);

  // The invoice: the goods, + the fee, + VAT at the settings' rate, and the customer's total.
  const invoice = (await loadInvoiceData(order.id))!;
  const row = (key: string) => invoice.bill.rows.find((r) => r.key === key);
  assert.equal(row('snappFee')?.amount, FEE);
  assert.equal(row('vat')?.amount, FEE_VAT);
  assert.match(row('vat')!.label, /مالیات بر ارزش افزوده ۱۰٪/);
  assert.equal(row('net')?.amount, PRICE + FEE + FEE_VAT);
  assert.equal(invoice.snappPay?.chargedAmount, PRICE + FEE + FEE_VAT);
  await assertInvariants();
});

test('a return when the customer paid the deductions gives back its share of the fee too', async () => {
  const s = await shop(true, CUSTOMER_PAYS);
  await sell(s, 2, 2 * PRICE);
  const two = snappPayAmounts(2 * PRICE, CUSTOMER_PAYS);
  const order = await prisma.order.findFirstOrThrow({ include: { items: true } });
  const result = await returnOrderItem(
    null,
    form({ orderId: order.id, orderItemId: order.items[0].id, quantity: '1', accountId: s.till.id, warehouseId: s.store.id }),
  );
  assert.equal(result.success, true, result.message);
  assert.equal(await balanceOf(s.till.id), 0);
  const sale = await prisma.snappPaySale.findFirstOrThrow();
  assert.equal(Number(sale.baseAmount), PRICE);
  // Half of everything comes off, to the Toman.
  assert.ok(Math.abs(Number(sale.feeAmount) - two.fee / 2) <= 1);
  assert.ok(Math.abs(Number(sale.vatAmount) - two.vat / 2) <= 1);
  const net = Number(sale.baseAmount) + Number(sale.feeAmount) + Number(sale.vatAmount) - Number(sale.commissionAmount) - Number(sale.commissionVatAmount);
  assert.equal(Number((await snappAccount()).balance), net);
  assert.equal((await getSnappPayOverview()).balance, net);
  // Revenue: 20M and the whole fee in, then 10M and half the fee back.
  const pl = await getProfitAndLoss();
  assert.equal(pl.totalIncome, 2 * PRICE + two.fee - Number(sale.feeAmount));
  await assertInvariants();
});

test('the VAT report counts the fee in the taxable amount', async () => {
  const s = await shop(true, CUSTOMER_PAYS);
  await sell(s, 1, PRICE);
  const report = await getSnappPayVatReport();
  assert.equal(report.rows.length, 1);
  assert.equal(report.totals.vat, FEE_VAT);
  assert.equal(report.totals.charged, PRICE + FEE + FEE_VAT);
  assert.equal(report.totals.vatDue, FEE_VAT - 139_578);
});

test('settings refuse rates at which the deductions cannot be passed on', async () => {
  const s = await shop();
  const saved = await saveSnappPaySettings({ ...CUSTOMER_PAYS, enabled: true, commissionRate: 95, commissionVatRate: 10, settlementAccountId: s.saman.id });
  assert.equal(saved.success, false);
  const storeBears = await saveSnappPaySettings({ ...STORE_BEARS, enabled: true, commissionRate: 95, commissionVatRate: 10, settlementAccountId: s.saman.id });
  assert.equal(storeBears.success, true, storeBears.message);
});

// ------------------------------------------------------------ the total registered in Snapp Pay

test('from the total registered in Snapp Pay: the price is it ÷ 1.1, and the total is exact', () => {
  // Snapp Pay's statement of 1405/09, in Toman.
  for (const [charged, base] of [[35_000_000, 31_818_182], [17_700_000, 16_090_909], [12_700_000, 11_545_455], [21_000_000, 19_090_909], [25_850_000, 23_500_000]]) {
    const a = snappPayAmountsForCharged(charged, STORE_BEARS)!;
    assert.equal(a.base, base);
    assert.equal(a.charged, charged);
    assert.equal(a.base + a.fee + a.vat, charged);
    assert.ok(Math.abs(a.vat - a.base * 0.1) <= 1);
  }
  assert.equal(snappPayAmountsForCharged(0, STORE_BEARS), null);
  assert.deepEqual(snappPayAmountsForCharged(35_528_897, CUSTOMER_PAYS), snappPayAmounts(28_000_000, CUSTOMER_PAYS));
});

test('a sale entered with its Snapp Pay total is booked at exactly that total; another share is refused', async () => {
  const s = await shop();
  // 10M list price, 9,900,000 registered in Snapp Pay: 9,000,000 + 900,000.
  const result = await sell(s, 1, 9_000_000, { discount: 1_000_000, snappPayCharged: 9_900_000 });
  assert.equal(result.success, true, result.message);
  const sale = await prisma.snappPaySale.findFirstOrThrow();
  assert.equal(Number(sale.baseAmount) + Number(sale.vatAmount), 9_900_000);
  await assertInvariants();
  const wrong = await sell(s, 1, 9_000_000, { discount: 1_000_000, snappPayCharged: 9_000_000 });
  assert.equal(wrong.success, false);
  assert.equal(await prisma.order.count(), 1);
});

/** One order, paid with Snapp Pay, 10% taken off the total registered there instead of ÷ 1.1. */
async function shortSale(s: Shop, extra: Record<string, unknown> = {}) {
  const result = await sell(s, 1, 9_000_000, { discount: 1_000_000, ...extra });
  assert.equal(result.success, true, result.message);
  return prisma.order.findFirstOrThrow({ orderBy: { createdAt: 'desc' }, include: { items: true } });
}

test('correcting a sale to the total Snapp Pay charged moves its price, VAT, commission and what is owed', async () => {
  const s = await shop();
  const order = await shortSale(s); // recorded 9,900,000; Snapp Pay charged 10,000,000
  const result = await correctSnappPayCharged(order.id, 10_000_000);
  assert.equal(result.success, true, result.message);

  const fixed = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { snappPay: true, items: true } });
  assert.equal(Number(fixed.totalAmount), PRICE);
  assert.equal(Number(fixed.items[0].price), PRICE);
  assert.equal(Number(fixed.discount), PRICE - 9_090_909);
  assert.equal(Number(fixed.paidAmount), 9_090_909);
  assert.equal(fixed.paymentStatus, 'PAID');
  assert.equal(Number(fixed.snappPay!.baseAmount), 9_090_909);
  assert.equal(Number(fixed.snappPay!.vatAmount), 909_091);
  assert.equal(Number(fixed.snappPay!.commissionAmount), 1_100_000);
  assert.equal(Number(fixed.snappPay!.commissionVatAmount), 110_000);
  assert.equal(Number((await snappAccount()).balance), 8_790_000);
  assert.equal((await getSnappPayOverview()).balance, 8_790_000);
  // Changed in place: still the sale's four rows.
  assert.equal(await prisma.transaction.count({ where: { orderId: order.id, category: { not: 'COGS' } } }), 4);
  const pl = await getProfitAndLoss();
  assert.equal(pl.totalIncome, 9_090_909);
  assert.equal(pl.totalExpense, 1_100_000 + COST);
  await assertInvariants();
  // The same again changes nothing.
  assert.equal((await correctSnappPayCharged(order.id, 10_000_000)).success, false);
});

test('a correction beyond the discount raises the unit prices; a lower one is a discount', async () => {
  const s = await shop();
  await sell(s, 3, 3 * PRICE);
  const order = await prisma.order.findFirstOrThrow({ include: { items: true } });
  const up = await correctSnappPayCharged(order.id, 33_500_000);
  assert.equal(up.success, true, up.message);
  let fixed = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });
  assert.equal(Number(fixed.totalAmount), 3 * Number(fixed.items[0].price));
  assert.equal(Number(fixed.totalAmount) - Number(fixed.discount), 30_454_545);
  assert.ok(Number(fixed.discount) >= 0 && Number(fixed.discount) < 3);
  await assertInvariants();
  const down = await correctSnappPayCharged(order.id, 22_000_000);
  assert.equal(down.success, true, down.message);
  fixed = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });
  assert.equal(Number(fixed.totalAmount) - Number(fixed.discount), 20_000_000);
  assert.equal(Number(fixed.paidAmount), 20_000_000);
  await assertInvariants();
});

test('a part paid in cash stays; an issued invoice follows the correction', async () => {
  const s = await shop();
  const order = await shortSale(s, { paidAmount: 2_000_000, snappPayAmount: 7_000_000 });
  const made = await createInvoiceFromOrder(order.id);
  assert.equal(made.success, true, made.message);
  const result = await correctSnappPayCharged(order.id, 7_810_000); // 7,100,000 + 710,000
  assert.equal(result.success, true, result.message);
  assert.equal(await balanceOf(s.till.id), 2_000_000);
  const invoice = await prisma.invoice.findUniqueOrThrow({ where: { orderId: order.id } });
  assert.equal(Number(invoice.total), 9_100_000 + 710_000);
  assert.equal(Number(invoice.tax), 710_000);
  assert.equal(invoice.status, 'PAID');
  await assertInvariants();
});

test('no correction once Snapp Pay has paid it out, after a return, or without the finance permission', async () => {
  const s = await shop();
  const settled = await shortSale(s);
  const [sale] = (await getSnappPayOverview()).pending;
  const deposit = await recordSnappPaySettlement({ saleIds: [sale.saleId], accountId: s.saman.id, receivedAmount: sale.net, expectedAmount: sale.net });
  assert.equal(deposit.success, true, deposit.message);
  assert.match((await correctSnappPayCharged(settled.id, 10_000_000)).message, /تسویه/);

  const returned = await shortSale(s);
  const back = await returnOrderItem(
    null,
    form({ orderId: returned.id, orderItemId: returned.items[0].id, quantity: '1', accountId: s.till.id, warehouseId: s.store.id }),
  );
  assert.equal(back.success, true, back.message);
  assert.equal((await correctSnappPayCharged(returned.id, 10_000_000)).success, false);

  const other = await shortSale(s);
  setTestRole('SALES');
  assert.equal((await correctSnappPayCharged(other.id, 10_000_000)).success, false);
  setTestRole('ADMIN');
  assert.equal(Number((await prisma.snappPaySale.findUniqueOrThrow({ where: { orderId: other.id } })).baseAmount), 9_000_000);
  await assertInvariants();
});

// ------------------------------------------------------------ the tracking code

test('a wrong tracking code is replaced on the sale and in its ledger rows, and no money moves', async () => {
  const s = await shop();
  await sell(s, 1, PRICE, { snappPayTrackingCode: '55458197' });
  await sell(s, 1, PRICE, { snappPayTrackingCode: '55458197' });
  const [first, second] = await prisma.order.findMany({ orderBy: { number: 'asc' } });
  const codes = async (orderId: string): Promise<string[]> =>
    (await prisma.transaction.findMany({ where: { orderId, account: { type: 'SNAPPPAY' } } })).map((row: any) => row.description ?? '');
  const balance = Number((await snappAccount()).balance);

  const result = await updateSnappPayTrackingCode(second.id, ' ۹۲۴۷۸۳۱۶ ');
  assert.equal(result.success, true, result.message);
  assert.equal((await prisma.snappPaySale.findUniqueOrThrow({ where: { orderId: second.id } })).trackingCode, '92478316');
  const rows = await codes(second.id);
  assert.equal(rows.length, 4);
  assert.ok(rows.every((text) => text.includes('کد پیگیری 92478316') && !text.includes('55458197')));
  assert.ok((await codes(first.id)).every((text) => text.includes('55458197')));
  assert.equal(Number((await snappAccount()).balance), balance);

  // Another order's code, the same code, and a role without the permission are refused.
  assert.match((await updateSnappPayTrackingCode(second.id, '55458197')).message, new RegExp(`#${first.number}`));
  assert.equal((await updateSnappPayTrackingCode(second.id, '92478316')).success, false);
  setTestRole('SALES');
  assert.equal((await updateSnappPayTrackingCode(second.id, '1')).success, false);
  setTestRole('ADMIN');

  // Cleared, then given again.
  assert.equal((await updateSnappPayTrackingCode(second.id, '')).success, true);
  assert.ok((await codes(second.id)).every((text) => !text.includes('کد پیگیری')));
  assert.equal((await updateSnappPayTrackingCode(second.id, '92478316')).success, true);
  assert.ok((await codes(second.id)).every((text) => text.includes(`سفارش #${second.number} - کد پیگیری 92478316`)));
  await assertInvariants();
});

test('the tracking code can still be corrected once Snapp Pay has paid the sale out', async () => {
  const s = await shop();
  await sell(s, 1, PRICE);
  const [sale] = (await getSnappPayOverview()).pending;
  const deposit = await recordSnappPaySettlement({ saleIds: [sale.saleId], accountId: s.saman.id, receivedAmount: sale.net, expectedAmount: sale.net });
  assert.equal(deposit.success, true, deposit.message);
  assert.equal((await updateSnappPayTrackingCode(sale.orderId, '92478316')).success, true);
  assert.equal((await getSnappPayOverview()).balance, 0);
  await assertInvariants();
});

// ------------------------------------------------------------ the commission rate

test("the default rates give Snapp Pay's deposit of 1405/09: 11% of the month's sales, VAT included", () => {
  const month = [21_000_000, 12_700_000, 12_700_000, 17_700_000, 35_000_000, 22_000_000, 25_850_000];
  const amounts = month.map((charged) => snappPayAmountsForCharged(charged, SNAPPPAY_DEFAULTS)!);
  assert.equal(amounts.reduce((sum, a) => sum + a.net, 0), 130_785_500);
  assert.equal(amounts.reduce((sum, a) => sum + a.commission, 0), 14_695_000);
  assert.equal(amounts.reduce((sum, a) => sum + a.commissionVat, 0), 1_469_500);
});

test("unsettled sales take the settings' new commission; settled ones, prices and VAT stay", async () => {
  const s = await shop(); // booked at 11% + its VAT
  const setRates = async (commissionRate: number, commissionVatRate = 10) => {
    const saved = await saveSnappPaySettings({ ...SNAPPPAY_DEFAULTS, commissionRate, commissionVatRate, enabled: true, settlementAccountId: s.saman.id });
    assert.equal(saved.success, true, saved.message);
  };
  await sell(s, 1, PRICE);
  const [paidOut] = (await getSnappPayOverview()).pending;
  assert.equal(paidOut.netAtSettings, null);
  assert.equal((await applySnappPayRates()).success, false, 'nothing to change');
  await recordSnappPaySettlement({ saleIds: [paidOut.saleId], accountId: s.saman.id, receivedAmount: NET, expectedAmount: NET });

  await sell(s, 1, PRICE);
  await sell(s, 2, 2 * PRICE);
  const partly = await prisma.order.findFirstOrThrow({ orderBy: { number: 'desc' }, include: { items: true } });
  const back = await returnOrderItem(null, form({ orderId: partly.id, orderItemId: partly.items[0].id, quantity: '1', accountId: s.till.id, warehouseId: s.store.id }));
  assert.equal(back.success, true, back.message);

  await setRates(10);
  const before = await getSnappPayOverview();
  assert.deepEqual(before.pending.map((sale) => [sale.net, sale.netAtSettings]), [[NET, 9_790_000], [NET, 9_790_000]]);
  setTestRole('SALES');
  assert.equal((await applySnappPayRates()).success, false);
  setTestRole('ADMIN');
  const result = await applySnappPayRates();
  assert.equal(result.success, true, result.message);

  const after = await getSnappPayOverview();
  assert.deepEqual(after.pending.map((sale) => [sale.net, sale.netAtSettings, sale.commission, sale.commissionVat, sale.vat]), [
    [9_790_000, null, 1_100_000, 110_000, 1_000_000],
    [9_790_000, null, 1_100_000, 110_000, 1_000_000],
  ]);
  assert.equal(after.balance, 2 * 9_790_000);
  assert.equal(after.adjustments.length, 0);
  assert.equal(Number((await prisma.snappPaySale.findUniqueOrThrow({ where: { id: paidOut.saleId } })).commissionAmount), 1_210_000);
  assert.equal(Number((await prisma.order.findUniqueOrThrow({ where: { id: partly.id } })).totalAmount), PRICE);
  await assertInvariants();

  // No VAT on the commission: its row goes, and comes back with the rate.
  await setRates(11, 0);
  assert.equal((await applySnappPayRates()).success, true);
  assert.equal((await getSnappPayOverview()).balance, 2 * 9_790_000);
  await assertInvariants();
  await setRates(10);
  assert.equal((await applySnappPayRates()).success, true);
  assert.equal((await getSnappPayOverview()).balance, 2 * 9_790_000);
  await assertInvariants();
});
