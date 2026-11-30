import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { prisma, resetDatabase, form } from '../helpers/db';
import { setTestRole } from '../stubs/auth';
import {
  adjustAccountBalance,
  deleteExpense,
  deleteInternalTransfer,
  recordBankCheck,
  recordExpense,
  recordInternalTransfer,
  updateExpense,
  updateInternalTransfer,
} from '@/actions/accounting';
import { Currency } from '@/lib/types';
import { assertBooksAddUp, balanceOf, openAccount } from './ledger';

// The actions log every refusal these tests provoke on purpose.
console.error = () => {};

const LOCKED = /پیش از تطبیق بانکی حساب «حساب bank»/;

beforeEach(async () => {
  setTestRole('ADMIN');
  await resetDatabase();
  await openAccount('bank', 100_000_000);
  await openAccount('saman', 100_000_000);
});
after(() => prisma.$disconnect());

/** A 50,000,000 expense paid from the bank account. */
async function pettyCash() {
  const result = await recordExpense(undefined, form({ amount: '50000000', currency: 'TOMAN', category: 'Other', description: 'تنخواه اول', accountId: 'bank' }));
  assert.equal(result.success, true, result.message);
  return (await prisma.transaction.findFirstOrThrow({ where: { type: 'EXPENSE' } })).id;
}
const edit = (id: string, fields: Partial<{ amount: number; accountId: string; description: string; category: string }>) =>
  updateExpense({ id, amount: 50_000_000, currency: Currency.TOMAN, category: 'Other', ...fields });

test('an expense the bank check confirmed is not deleted, re-priced or moved to another account; its wording still is', async () => {
  const id = await pettyCash();
  await sleep(5);
  // The bank says 49,000,000: the ERP is set to it, and every row of the account is confirmed.
  assert.equal((await adjustAccountBalance({ accountId: 'bank', targetBalance: 49_000_000 })).success, true);

  for (const refused of [await deleteExpense(id), await edit(id, { accountId: 'saman' }), await edit(id, { amount: 40_000_000 })]) {
    assert.equal(refused.success, false);
    assert.match(refused.message!, LOCKED);
  }
  assert.deepEqual([await balanceOf('bank'), await balanceOf('saman')], [49_000_000, 100_000_000]);

  const reworded = await edit(id, { description: 'تنخواه اول بوم', category: 'Office' });
  assert.equal(reworded.success, true, reworded.message);
  assert.equal(await balanceOf('bank'), 49_000_000);
  await assertBooksAddUp();
});

test('a check that found no gap confirms the rows too; one that only recorded a gap confirms nothing', async () => {
  const id = await pettyCash();
  await sleep(5);
  // The bank is 1,000,000 short of the ERP: recorded, not corrected. The rows are still being put right.
  assert.equal((await recordBankCheck({ accountId: 'bank', bankBalance: 49_000_000 })).success, true);
  assert.equal((await edit(id, { amount: 51_000_000 })).success, true);
  await sleep(5);
  // Now the bank and the ERP agree.
  assert.equal((await recordBankCheck({ accountId: 'bank', bankBalance: 49_000_000 })).success, true);
  assert.match((await deleteExpense(id)).message!, LOCKED);
  assert.equal(await balanceOf('bank'), 49_000_000);
});

test('a row entered after the check is free, and so is a row on an account that was never checked', async () => {
  assert.equal((await adjustAccountBalance({ accountId: 'bank', targetBalance: 90_000_000 })).success, true);
  await sleep(5);
  const id = await pettyCash();
  assert.equal((await edit(id, { amount: 40_000_000 })).success, true);
  // Moved onto saman, which no check covers.
  assert.equal((await edit(id, { amount: 40_000_000, accountId: 'saman' })).success, true);
  assert.equal((await deleteExpense(id)).success, true);
  assert.deepEqual([await balanceOf('bank'), await balanceOf('saman')], [90_000_000, 100_000_000]);
  await assertBooksAddUp();
});

test('a transfer one of whose accounts was checked since keeps its amount and accounts, and is not deleted', async () => {
  const made = await recordInternalTransfer(undefined, form({ fromAccountId: 'bank', toAccountId: 'saman', amount: '10000000' }));
  assert.equal(made.success, true, made.message);
  const leg = await prisma.transaction.findFirstOrThrow({ where: { type: 'TRANSFER' } });
  const transferId = leg.transferGroupId ?? leg.id;
  await sleep(5);
  assert.equal((await adjustAccountBalance({ accountId: 'bank', targetBalance: 89_000_000 })).success, true);

  const repriced = await updateInternalTransfer({ id: transferId, fromAccountId: 'bank', toAccountId: 'saman', amount: 12_000_000 });
  assert.match(repriced.message!, LOCKED);
  assert.match((await deleteInternalTransfer(transferId)).message!, LOCKED);
  const reworded = await updateInternalTransfer({ id: transferId, fromAccountId: 'bank', toAccountId: 'saman', amount: 10_000_000, description: 'انتقال مهر' });
  assert.equal(reworded.success, true, reworded.message);
  assert.deepEqual([await balanceOf('bank'), await balanceOf('saman')], [89_000_000, 110_000_000]);
  await assertBooksAddUp();
});
