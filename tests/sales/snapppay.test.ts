import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { prisma, resetDatabase, form } from '../helpers/db';
import { beforeQuery } from '../helpers/hooks';
import { setTestRole } from '../stubs/auth';
import { cancelOrder, createOrder, getOrder } from '@/actions/sales';
import { returnOrderItem } from '@/actions/order-return';
import { getProfitAndLoss } from '@/actions/reporting';
import { getBalanceSheet } from '@/actions/reports';
import {
  getSnappPayOverview,
  getSnappPayVatReport,
  recordSnappPaySettlement,
  saveSnappPaySettings,
  undoSnappPaySettlement,
} from '@/actions/snapppay';
import { SNAPPPAY_DEFAULTS, expectedPayoutDate, snappPayAmounts } from '@/lib/snapppay';
import { DUPLICATE_REQUEST_MESSAGE } from '@/lib/request-id';
import { assertInvariants, balanceOf, openAccount, stockIn } from './world';

console.error = () => {};

const PRICE = 10_000_000;
const COST = 4_000_000;
// 10,000,000 + 10% VAT = 11,000,000 charged; 11% commission 1,210,000; its 10% VAT 121,000.
const NET = 9_669_000;

beforeEach(async () => {
  beforeQuery.fn = null;
  setTestRole('ADMIN');
  await resetDatabase();
});
after(() => prisma.$disconnect());

async function shop(enabled = true) {
  const store = await prisma.warehouse.create({ data: { name: 'مشاهیر' } });
  const frame = await prisma.product.create({ data: { name: 'PANJ - Blue', sku: 'PANJ/BLUE', costPrice: COST, sellPrice: PRICE } });
  await stockIn(frame.id, store.id, 10);
  const customer = await prisma.customer.create({ data: { name: 'سارا' } });
  const saman = await openAccount('بانک سامان');
  const till = await openAccount('صندوق', { type: 'CASH' });
  const saved = await saveSnappPaySettings({ ...SNAPPPAY_DEFAULTS, enabled, settlementAccountId: saman.id });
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

test('the amounts: VAT on top, commission on what was charged, VAT on the commission', () => {
  assert.deepEqual(snappPayAmounts(PRICE, SNAPPPAY_DEFAULTS), {
    base: PRICE,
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
  assert.equal(Number((await snappAccount()).balance), snappPayAmounts(6_000_000, SNAPPPAY_DEFAULTS).net);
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
