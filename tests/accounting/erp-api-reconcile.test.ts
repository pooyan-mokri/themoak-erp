// Bank reconciliation over the ERP API (src/lib/erp-api-reconcile.ts). Pooyan, 2026-12-01: reconciling three bank
// accounts with Claude, every fix that was not a new row (an expense booked twice, a wrong amount, «اصلاح موجودی»)
// ended up on a list of manual work, because the connector could only add rows. These four do what the
// reconciliation and expenses pages do, as the key's person, with the same rules: admin only, a row a bank check
// confirmed keeps its amount and account, a row another document owns is changed only from that document.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { prisma, resetDatabase } from '../helpers/db';
import { setTestRole } from '../stubs/auth';
import { GET, POST } from '@/app/api/erp/route';
import { createApiKey } from '@/actions/api-keys';
import { balanceOf, driftOf, openAccount } from './ledger';

console.error = () => {};

const FULL = 'owner-full-key-for-reconcile-tests';
const SITE = 'site-key-for-reconcile-tests';

beforeEach(async () => {
  process.env.ERP_API_SECRET = FULL;
  process.env.ERP_SITE_API_SECRET = SITE;
  setTestRole('ADMIN');
  await resetDatabase();
  await prisma.user.create({ data: { id: 'test-user', name: 'مدیر', email: 'owner@x.test', password: 'x', role: 'ADMIN' } });
  await openAccount('bank', 20_000_000, 'TOMAN', { name: 'اقتصاد نوین' });
  await openAccount('other', 20_000_000, 'TOMAN', { name: 'دهقانی' });
});
after(() => prisma.$disconnect());

async function keyFor(role: string) {
  const user = await prisma.user.create({ data: { name: role, email: `${role.toLowerCase()}@x.test`, password: 'x', role: role as any } });
  setTestRole('ADMIN');
  const made: any = await createApiKey(user.id, 'Claude');
  assert.equal(made.success, true);
  return made.key as string;
}

const post = async (body: Record<string, unknown>, key: string) => {
  const res = await POST(
    new NextRequest('http://localhost/api/erp', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: await res.json() };
};

/** An expense of `amount` booked from `account` through the API, as the connector does. */
async function expense(key: string, amount: number, account = 'bank', description = 'خرید لوازم پذیرایی') {
  const { status, body } = await post({ action: 'expense', accountId: account, amount, currency: 'TOMAN', description, category: 'Marketing', date: '2026-09-25' }, key);
  assert.equal(status, 200, JSON.stringify(body));
  return body.transactions[0].id as string;
}

test('the admin edits an expense: only what is given changes, and both balances follow a move', async () => {
  const admin = await keyFor('ADMIN');
  const id = await expense(admin, 15_000_000);

  // The card purchases behind it came to 11,511,680: the amount alone is put right.
  let r = await post({ action: 'updateExpense', id, amount: 11_511_680 }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.after.amount, 11_511_680);
  assert.equal(r.body.after.category, 'Marketing');
  assert.equal(r.body.after.description, 'خرید لوازم پذیرایی');
  assert.equal(await balanceOf('bank'), 20_000_000 - 11_511_680);

  // Booked on the wrong account: moved, and each account's books still add up.
  r = await post({ action: 'updateExpense', id, accountId: 'other' }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await balanceOf('bank'), 20_000_000);
  assert.equal(await balanceOf('other'), 20_000_000 - 11_511_680);
  assert.equal(await driftOf('bank'), 0);
  assert.equal(await driftOf('other'), 0);

  // Nothing to change is refused, not a silent no-op.
  r = await post({ action: 'updateExpense', id }, admin);
  assert.equal(r.status, 400);
});

test('the admin deletes an expense and its amount goes back to the account', async () => {
  const admin = await keyFor('ADMIN');
  const id = await expense(admin, 5_800_000, 'bank', 'ناهار روز تولید محتوا');
  assert.equal(await balanceOf('bank'), 14_200_000);
  const r = await post({ action: 'deleteExpense', id }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.deleted.amount, 5_800_000);
  assert.equal(r.body.account.balance, 20_000_000);
  assert.equal(await prisma.transaction.count({ where: { id } }), 0);
  assert.equal(await driftOf('bank'), 0);
});

test('«اصلاح موجودی» sets the bank figure with a note, then locks the rows it confirmed', async () => {
  const admin = await keyFor('ADMIN');
  const id = await expense(admin, 1_000_000);

  // No reason, no correction.
  assert.equal((await post({ action: 'adjustBalance', accountId: 'bank', targetBalance: 18_500_000 }, admin)).status, 400);

  const r = await post({ action: 'adjustBalance', accountId: 'bank', targetBalance: 18_500_000, note: 'حقوق ۱۴۰۵/۶ روی دهقانی ثبت شده بود' }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.balanceBefore, 19_000_000);
  assert.equal(r.body.account.balance, 18_500_000);
  assert.equal(r.body.delta, -500_000);
  const row = await prisma.transaction.findFirstOrThrow({ where: { accountId: 'bank', category: 'اصلاح موجودی' } });
  assert.match(row.description ?? '', /حقوق ۱۴۰۵\/۶ روی دهقانی ثبت شده بود/);
  assert.equal(await prisma.bankCheck.count({ where: { accountId: 'bank' } }), 1);
  assert.equal(await driftOf('bank'), 0);

  // The expense the check confirmed keeps its amount and account; its description may still change.
  const locked = await post({ action: 'updateExpense', id, amount: 900_000 }, admin);
  assert.equal(locked.status, 422);
  assert.equal((await post({ action: 'deleteExpense', id }, admin)).status, 422);
  const renamed = await post({ action: 'updateExpense', id, description: 'پذیرایی' }, admin);
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(await balanceOf('bank'), 18_500_000);
});

test('a bank check keeps the bank figure and changes nothing', async () => {
  const admin = await keyFor('ADMIN');
  const r = await post({ action: 'bankCheck', accountId: 'bank', bankBalance: 19_999_000, note: 'صورت‌حساب ۰۹/۱۰' }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.gap, 1_000);
  assert.equal(await balanceOf('bank'), 20_000_000);
  assert.equal(await prisma.transaction.count({ where: { accountId: 'bank', category: 'اصلاح موجودی' } }), 0);
});

test('only an admin, and only with a personal key: an accountant and the full key are refused, and nothing moves', async () => {
  const admin = await keyFor('ADMIN');
  const id = await expense(admin, 1_000_000);
  const accountant = await keyFor('ACCOUNTANT');

  for (const body of [
    { action: 'updateExpense', id, amount: 1 },
    { action: 'deleteExpense', id },
    { action: 'adjustBalance', accountId: 'bank', targetBalance: 0, note: 'x' },
    { action: 'bankCheck', accountId: 'bank', bankBalance: 0 },
  ]) {
    assert.equal((await post(body, accountant)).status, 403, `${body.action} with an accountant's key`);
    assert.equal((await post(body, FULL)).status, 403, `${body.action} with the full key`);
    assert.equal((await post(body, SITE)).status, 403, `${body.action} with the site key`);
  }
  assert.equal(await balanceOf('bank'), 19_000_000);
  assert.equal(await prisma.bankCheck.count(), 0);

  // whoami lists the four to the admin only, so the connector offers them to the admin only.
  const me = async (key: string) => (await (await GET(new NextRequest('http://localhost/api/erp?action=whoami', { headers: { authorization: `Bearer ${key}` } }))).json()).actions;
  const four = ['adjustBalance', 'bankCheck', 'updateExpense', 'deleteExpense'];
  for (const a of four) {
    assert.ok((await me(admin)).includes(a), a);
    assert.ok(!(await me(accountant)).includes(a), a);
  }
});
