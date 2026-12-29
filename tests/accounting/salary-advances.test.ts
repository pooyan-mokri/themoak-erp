import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { prisma, resetDatabase, form } from '../helpers/db';
import { beforeQuery } from '../helpers/hooks';
import { setTestRole } from '../stubs/auth';
import { createPayroll, recordPayrollPayment, updatePayroll } from '@/actions/payroll';
import { cancelSalaryAdvance, createSalaryAdvance, getSalaryAdvances } from '@/actions/salary-advance';
import { deleteExpense } from '@/actions/accounting';
import { deleteEmployee } from '@/actions/employee';
import { assertBooksAddUp, balanceOf, openAccount } from './ledger';
import { uploadReceipt } from '@/actions/upload';
import { readReceipt } from '@/lib/receipt-storage';
import { INVALID_RECEIPT_MESSAGE } from '@/lib/receipt-ref';

// The actions log every refusal these tests provoke on purpose.
console.error = () => {};

let sara: { id: string };

beforeEach(async () => {
  setTestRole('ADMIN');
  beforeQuery.fn = null;
  await resetDatabase();
  await prisma.user.create({ data: { id: 'test-user', name: 'Test', email: 'test@example.com', password: 'x' } });
  await openAccount('bank', 100_000_000);
  sara = await prisma.employee.create({ data: { name: 'سارا', salary: 30_000_000 } });
});
after(() => prisma.$disconnect());

/** net = amount + bonuses − deductions − advances, and the advances on a payslip are the ones linked to it. */
async function assertPayslipsAddUp() {
  for (const p of await prisma.payroll.findMany({ include: { payments: true, salaryAdvances: true } })) {
    const [amount, bonuses, deductions, advances, net, paid] = [p.amount, p.bonuses, p.deductions, p.advances, p.netAmount, p.paidAmount].map(Number);
    assert.equal(net, amount + bonuses - deductions - advances, 'net = amount + bonuses − deductions − advances');
    assert.equal(advances, p.salaryAdvances.reduce((sum: number, a: any) => sum + Number(a.amount), 0), 'advances are the linked ones');
    assert.ok(p.salaryAdvances.every((a: any) => a.status === 'DEDUCTED'));
    assert.equal(paid, p.payments.reduce((sum: number, x: any) => sum + Number(x.amount), 0));
    assert.equal(p.status, paid >= net - 0.01 ? 'PAID' : paid > 0 ? 'PARTIAL' : 'PENDING');
  }
  await assertBooksAddUp();
}

const advance = (fields: Record<string, string> = {}) =>
  createSalaryAdvance(undefined, form({ employeeId: sara.id, amount: '5000000', accountId: 'bank', periodMonth: '7', periodYear: '1405', ...fields }));

const payslip = (fields: Record<string, string> = {}) =>
  createPayroll(undefined, form({ employeeId: sara.id, amount: '30000000', periodMonth: '7', periodYear: '1405', ...fields }));

test('an advance pays out at once as salary, waits for its payslip, and the payslip takes it off the net pay', async () => {
  const given = await advance({ date: '2026-10-10T08:00:00.000Z', description: 'خرید خانه' });
  assert.equal(given.success, true, given.message);
  assert.match(given.message!, /کسر می‌شود/);

  const a = await prisma.salaryAdvance.findFirstOrThrow({ include: { transaction: true } });
  assert.deepEqual([Number(a.amount), a.status, a.payrollId, a.periodMonth, a.periodYear], [5_000_000, 'OPEN', null, 7, 1405]);
  assert.deepEqual(
    [a.transaction!.type, a.transaction!.category, Number(a.transaction!.amountInToman), a.transaction!.date.toISOString()],
    ['EXPENSE', 'Salary', 5_000_000, '2026-10-10T08:00:00.000Z'],
  );
  assert.match(a.transaction!.description!, /مساعده - سارا - 1405\/7: خرید خانه/);
  assert.equal(await balanceOf('bank'), 95_000_000);

  const created = await payslip({ bonuses: '2000000', deductions: '1000000' });
  assert.equal(created.success, true, created.message);
  assert.match(created.message!, /مساعده/);
  const p = await prisma.payroll.findFirstOrThrow();
  assert.deepEqual([Number(p.advances), Number(p.netAmount), p.status], [5_000_000, 26_000_000, 'PENDING']);
  assert.deepEqual(
    await prisma.salaryAdvance.findFirstOrThrow().then((x: any) => [x.status, x.payrollId]),
    ['DEDUCTED', p.id],
  );

  // Paying the rest: the month cost 31,000,000 out of the bank in all.
  assert.equal((await recordPayrollPayment(undefined, form({ payrollId: p.id, amount: '26000000', accountId: 'bank' }))).success, true);
  assert.equal(await balanceOf('bank'), 69_000_000);
  assert.equal((await prisma.payroll.findFirstOrThrow()).status, 'PAID');
  await assertPayslipsAddUp();
});

test('an advance for a month whose payslip is recorded comes off it at once, and is refused beyond what is left unpaid', async () => {
  assert.equal((await payslip()).success, true);
  const p = await prisma.payroll.findFirstOrThrow();
  assert.equal((await recordPayrollPayment(undefined, form({ payrollId: p.id, amount: '20000000', accountId: 'bank' }))).success, true);

  const tooMuch = await advance({ amount: '10000001' });
  assert.equal(tooMuch.success, false);
  assert.match(tooMuch.message!, /فقط .* پرداخت‌نشده مانده/);
  assert.equal(await prisma.salaryAdvance.count(), 0);
  assert.equal(await balanceOf('bank'), 80_000_000);

  const given = await advance({ amount: '4000000' });
  assert.equal(given.success, true, given.message);
  assert.match(given.message!, /کسر شد/);
  const now = await prisma.payroll.findFirstOrThrow();
  assert.deepEqual([Number(now.advances), Number(now.netAmount), now.status], [4_000_000, 26_000_000, 'PARTIAL']);
  assert.equal((await prisma.salaryAdvance.findFirstOrThrow()).status, 'DEDUCTED');

  // The rest of the month to the last toman: the payslip is paid.
  assert.equal((await advance({ amount: '6000000' })).success, true);
  assert.equal((await prisma.payroll.findFirstOrThrow()).status, 'PAID');
  assert.equal(await balanceOf('bank'), 70_000_000);
  await assertPayslipsAddUp();
});

test('a payslip takes open advances of its month and earlier, oldest first, as many as fit; the rest wait for the next', async () => {
  assert.equal((await advance({ periodMonth: '6', amount: '10000000' })).success, true);
  assert.equal((await advance({ periodMonth: '7', amount: '15000000' })).success, true);
  assert.equal((await advance({ periodMonth: '7', amount: '8000000' })).success, true);
  assert.equal((await advance({ periodMonth: '8', amount: '1000000' })).success, true, 'a later month waits');

  const created = await payslip();
  assert.equal(created.success, true, created.message);
  assert.match(created.message!, /از فیش بعدی کسر می‌شود/);
  let p = await prisma.payroll.findFirstOrThrow();
  // 10 + 15 fit in 30; the 8 does not, nor is the month-8 one this payslip's.
  assert.deepEqual([Number(p.advances), Number(p.netAmount)], [25_000_000, 5_000_000]);
  const open = await prisma.salaryAdvance.findMany({ where: { status: 'OPEN' }, orderBy: { periodMonth: 'asc' } });
  assert.deepEqual(open.map((a: any) => [a.periodMonth, Number(a.amount)]), [[7, 8_000_000], [8, 1_000_000]]);

  assert.equal((await payslip({ periodMonth: '8' })).success, true);
  p = await prisma.payroll.findFirstOrThrow({ where: { periodMonth: 8 } });
  assert.deepEqual([Number(p.advances), Number(p.netAmount)], [9_000_000, 21_000_000]);
  assert.equal(await prisma.salaryAdvance.count({ where: { status: 'OPEN' } }), 0);
  await assertPayslipsAddUp();
});

test('advances covering the whole net pay leave a payslip paid with nothing to pay', async () => {
  assert.equal((await advance({ amount: '30000000' })).success, true);
  assert.equal((await payslip()).success, true);
  const p = await prisma.payroll.findFirstOrThrow();
  assert.deepEqual([Number(p.netAmount), p.status], [0, 'PAID']);
  await assertPayslipsAddUp();
});

test('editing a payslip keeps its advances, and refuses a net pay below them', async () => {
  assert.equal((await advance({ amount: '10000000' })).success, true);
  assert.equal((await payslip()).success, true);
  const p = await prisma.payroll.findFirstOrThrow();

  const edited = await updatePayroll(p.id, { amount: 30_000_000, bonuses: 4_000_000, deductions: 0 });
  assert.equal(edited.success, true, edited.message);
  assert.deepEqual(await prisma.payroll.findFirstOrThrow().then((x: any) => [Number(x.advances), Number(x.netAmount)]), [10_000_000, 24_000_000]);

  const below = await updatePayroll(p.id, { amount: 9_000_000, bonuses: 0, deductions: 0 });
  assert.equal(below.success, false);
  assert.match(below.message!, /مساعده/);
  assert.equal(Number((await prisma.payroll.findFirstOrThrow()).netAmount), 24_000_000);
  await assertPayslipsAddUp();
});

test('an open advance can be cancelled by an admin and its money comes back; one on a payslip cannot', async () => {
  assert.equal((await advance({ periodMonth: '8' })).success, true);
  assert.equal((await advance()).success, true);
  assert.equal((await payslip()).success, true);
  const [later, taken] = await Promise.all([
    prisma.salaryAdvance.findFirstOrThrow({ where: { periodMonth: 8 } }),
    prisma.salaryAdvance.findFirstOrThrow({ where: { periodMonth: 7 } }),
  ]);
  assert.equal(await balanceOf('bank'), 90_000_000);

  setTestRole('ACCOUNTANT');
  assert.equal((await cancelSalaryAdvance(later.id)).success, false);
  setTestRole('ADMIN');

  const refused = await cancelSalaryAdvance(taken.id);
  assert.equal(refused.success, false);
  assert.match(refused.message!, /کسر شده/);

  const cancelled = await cancelSalaryAdvance(later.id);
  assert.equal(cancelled.success, true, cancelled.message);
  assert.equal(await prisma.salaryAdvance.count(), 1);
  assert.equal(await prisma.transaction.count({ where: { category: 'Salary' } }), 1);
  assert.equal(await balanceOf('bank'), 95_000_000);
  await assertPayslipsAddUp();
});

test('the advance’s money row cannot be deleted from the expenses, and an employee with an advance cannot be deleted', async () => {
  assert.equal((await advance()).success, true);
  const row = await prisma.transaction.findFirstOrThrow({ where: { category: 'Salary' } });
  const refused = await deleteExpense(row.id);
  assert.equal(refused.success, false);
  assert.match(refused.message!, /مساعده/);

  const kept = await deleteEmployee(sara.id);
  assert.equal(kept.success, false);
  assert.equal(await prisma.employee.count(), 1);
  await assertBooksAddUp();
});

test('an advance is refused for an unknown employee or account, an account that cannot cover it, or a bad amount or month, and moves nothing', async () => {
  await openAccount('small', 1_000_000);
  const cases: [Record<string, string>, RegExp][] = [
    [{ employeeId: 'nobody' }, /کارمند یافت نشد/],
    [{ accountId: 'nowhere' }, /حساب یافت نشد/],
    [{ accountId: 'small' }, /کافی نیست/],
    [{ amount: '0' }, /فیلدهای الزامی/],
    [{ amount: '-5' }, /فیلدهای الزامی/],
    [{ periodMonth: '13' }, /فیلدهای الزامی/],
    [{ periodYear: '1399' }, /فیلدهای الزامی/],
    [{ date: '1404-07-10' }, /تاریخ پرداخت ممکن نیست/],
  ];
  for (const [fields, message] of cases) {
    const result = await advance(fields);
    assert.equal(result.success, false, JSON.stringify(fields));
    assert.match(result.message!, message, JSON.stringify(fields));
  }
  assert.equal(await prisma.salaryAdvance.count(), 0);
  assert.equal(await balanceOf('bank'), 100_000_000);

  // Persian digits are read as digits, and the same submission twice books once.
  const twice = { amount: '۲۰۰۰۰۰۰', requestId: 'one-advance' };
  assert.equal((await advance(twice)).success, true);
  assert.equal((await advance(twice)).success, true);
  assert.equal(await prisma.salaryAdvance.count(), 1);
  assert.equal(await balanceOf('bank'), 98_000_000);
  const listed = await getSalaryAdvances();
  assert.deepEqual(listed.map((a) => [a.employee.name, a.amount, a.status]), [['سارا', 2_000_000, 'OPEN']]);
  await assertBooksAddUp();
});

test('an advance keeps the document given with it on its money row; a bad or already-used file is refused; cancelling it deletes the file', async () => {
  const photo = new FormData();
  photo.append('file', new File([new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('signed request')]))], 'r', { type: 'image/png' }));
  const uploaded: any = await uploadReceipt(photo);
  assert.equal(uploaded.success, true, uploaded.error);
  const ref: string = uploaded.url;

  const bad = await advance({ receiptUrl: 'https://example.com/x.png' });
  assert.deepEqual([bad.success, bad.message], [false, INVALID_RECEIPT_MESSAGE]);
  assert.equal(await prisma.salaryAdvance.count(), 0);

  const given = await advance({ receiptUrl: ref, periodMonth: '8' });
  assert.equal(given.success, true, given.message);
  const row = await prisma.transaction.findFirstOrThrow({ where: { category: 'Salary' } });
  assert.equal(row.receiptUrl, ref);
  const [listed] = await getSalaryAdvances();
  assert.deepEqual([listed.receiptUrl, listed.transactionId], [ref, row.id]);

  const reused = await advance({ receiptUrl: ref });
  assert.equal(reused.success, false);
  assert.match(reused.message!, /به تراکنش دیگری وصل است/);
  assert.equal(await prisma.salaryAdvance.count(), 1);

  assert.notEqual(await readReceipt(ref), null);
  assert.equal((await cancelSalaryAdvance(listed.id)).success, true);
  assert.equal(await readReceipt(ref), null, 'the document went with the advance');
  await assertBooksAddUp();
});
