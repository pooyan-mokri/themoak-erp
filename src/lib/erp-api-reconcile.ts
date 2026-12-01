/**
 * Bank reconciliation over the ERP API (/api/erp), for the connector: what the page
 * «تطبیق حساب» (حسابداری ← تطبیق) and the expenses page do, and nothing more.
 *
 *   adjustBalance  «اصلاح موجودی»: set an account to its bank figure with a dated ADJUSTMENT row and a bank check
 *   bankCheck      «ثبت موجودی بانک»: keep the bank's figure next to the ERP's, change nothing
 *   updateExpense  edit an expense (amount, account, date, category, description)
 *   deleteExpense  delete an expense
 *
 * Each runs the app's own server action (src/actions/accounting.ts) inside runAsApiUser, so it is done in the
 * name of the key's person, checks that person's role (these four are the admin's, as on the screens) and keeps
 * every rule the screens keep: a row a bank check confirmed keeps its amount and its account
 * (src/lib/bank-check-lock.ts), and a row another document owns (payroll, a purchase order, a return …) is
 * changed only from that document. Pooyan, 2026-12-01: the reconciliation of three bank accounts with Claude
 * stopped at «کار دستی» because the connector could only add rows.
 *
 * The owner's full key has no person to act as, so it is refused these four (see route.ts).
 */
import { prisma } from '@/lib/prisma';
import { currentApiActor } from '@/lib/api-actor';
import { apiTag } from '@/lib/api-keys';
import { logActivity } from '@/lib/activity-log';
import { adjustAccountBalance, deleteExpense, recordBankCheck, updateExpense } from '@/actions/accounting';

export const RECONCILE_POST_ACTIONS = ['adjustBalance', 'bankCheck', 'updateExpense', 'deleteExpense'];

type Reply = { status: number; body: any };

const refuse = (status: number, error: string): Reply => ({ status, body: { success: false, error } });

/** A finite number from a JSON number or a numeric string, else null. */
function readNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.replace(/[,٬_\s]/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** A Gregorian day as the rest of the API reads it (route.ts readMoneyInput), or why it cannot be one. */
function readDay(value: unknown): Date | string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return 'date must be a Gregorian date string, YYYY-MM-DD.';
  if (/^1[34]\d\d[-/]/.test(value.trim())) return `date "${value}" looks like a Jalali (Shamsi) date; send the Gregorian date, e.g. 2026-09-21.`;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return `date "${value}" is not a valid date; use YYYY-MM-DD.`;
  return date;
}

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

async function accountNow(accountId: string) {
  const a = await prisma.account.findUnique({ where: { id: accountId }, select: { id: true, name: true, currency: true, balance: true } });
  return a && { id: a.id, name: a.name, currency: a.currency, balance: Number(a.balance) };
}

/** An expense as the answer shows it. */
async function expenseRow(id: string) {
  const t = await prisma.transaction.findUnique({ where: { id }, include: { account: { select: { name: true } } } });
  if (!t) return null;
  return {
    id: t.id,
    type: t.type,
    date: t.date,
    amount: Number(t.amount),
    currency: t.currency,
    amountInToman: Number(t.amountInToman),
    category: t.category,
    description: t.description,
    accountId: t.accountId,
    account: (t as any).account?.name ?? null,
  };
}

/** The line «${tag}: …» this call writes to the activity log, under the person's id; null outside a person's call. */
function logLine(details: string) {
  const person = currentApiActor();
  return person ? { id: person.id, text: `${apiTag(person)}: ${details}` } : null;
}

export async function reconcilePost(action: string, fields: any): Promise<Reply> {
  switch (action) {
    // ── اصلاح موجودی ───────────────────────────────────────────────────────────
    case 'adjustBalance': {
      const accountId = text(fields.accountId);
      const target = readNumber(fields.targetBalance);
      const note = text(fields.note);
      if (!accountId || target === null) return refuse(400, 'accountId and targetBalance required');
      // A correction with no reason is the gap the reconciliation page exists to explain.
      if (!note) return refuse(400, 'note required: why the ERP differs from the bank (it is written on the row)');
      const before = await accountNow(accountId);
      if (!before) return refuse(404, 'Account not found');
      const result = await adjustAccountBalance({ accountId, targetBalance: target, note });
      if (!result.success) return refuse(422, result.message ?? 'refused');
      const after = await accountNow(accountId);
      {
        const line = logLine(`اصلاح موجودی «${before.name}» از ${Math.round(before.balance).toLocaleString('fa-IR')} به ${Math.round(target).toLocaleString('fa-IR')} — ${note}`);
        if (line) await logActivity(line.id, 'API_ADJUST_BALANCE', line.text);
      }
      return { status: 200, body: { success: true, message: result.message, account: after, balanceBefore: before.balance, delta: (after?.balance ?? target) - before.balance } };
    }

    // ── ثبت موجودی بانک ────────────────────────────────────────────────────────
    case 'bankCheck': {
      const accountId = text(fields.accountId);
      const bankBalance = readNumber(fields.bankBalance);
      if (!accountId || bankBalance === null) return refuse(400, 'accountId and bankBalance required');
      const account = await accountNow(accountId);
      if (!account) return refuse(404, 'Account not found');
      const result = await recordBankCheck({ accountId, bankBalance, note: text(fields.note) });
      if (!result.success) return refuse(422, result.message ?? 'refused');
      {
        const line = logLine(`ثبت موجودی بانک «${account.name}»: ${Math.round(bankBalance).toLocaleString('fa-IR')}`);
        if (line) await logActivity(line.id, 'API_BANK_CHECK', line.text);
      }
      return { status: 200, body: { success: true, message: result.message, account, bankBalance, gap: account.balance - bankBalance } };
    }

    // ── ویرایش هزینه ───────────────────────────────────────────────────────────
    case 'updateExpense': {
      const id = text(fields.id);
      if (!id) return refuse(400, 'id required');
      const before = await expenseRow(id);
      if (!before || before.type !== 'EXPENSE') return refuse(404, 'Expense not found (only EXPENSE rows; see erp_transactions)');
      const amount = fields.amount == null || fields.amount === '' ? before.amount : readNumber(fields.amount);
      if (amount === null || amount <= 0) return refuse(422, 'amount must be a number greater than 0');
      const date = readDay(fields.date);
      if (typeof date === 'string') return refuse(422, date);
      const currency = text(fields.currency) ?? before.currency;
      const changes = ['amount', 'accountId', 'date', 'category', 'description', 'currency'].filter((k) => fields[k] != null && fields[k] !== '');
      if (!changes.length) return refuse(400, 'nothing to change: give amount, accountId, date, category or description');
      const result = await updateExpense({
        id,
        amount,
        currency: currency as any,
        category: text(fields.category) ?? before.category ?? 'هزینه',
        description: text(fields.description) ?? before.description ?? undefined,
        date: date ? date.toISOString() : undefined,
        accountId: text(fields.accountId),
      });
      if (!result.success) return refuse(422, result.message ?? 'refused');
      const after = await expenseRow(id);
      const accounts = await Promise.all([...new Set([before.accountId, after?.accountId].filter(Boolean) as string[])].map(accountNow));
      {
        const line = logLine(`ویرایش هزینه ${id}: ${changes.join('، ')}`);
        if (line) await logActivity(line.id, 'API_UPDATE_EXPENSE', line.text);
      }
      return { status: 200, body: { success: true, message: result.message, before, after, accounts } };
    }

    // ── حذف هزینه ─────────────────────────────────────────────────────────────
    case 'deleteExpense': {
      const id = text(fields.id);
      if (!id) return refuse(400, 'id required');
      const before = await expenseRow(id);
      if (!before || before.type !== 'EXPENSE') return refuse(404, 'Expense not found (only EXPENSE rows; see erp_transactions)');
      const result = await deleteExpense(id);
      if (!result.success) return refuse(422, result.message ?? 'refused');
      const account = before.accountId ? await accountNow(before.accountId) : null;
      {
        const line = logLine(`حذف هزینه ${id}: ${before.amount.toLocaleString('fa-IR')} — ${before.description ?? ''}`);
        if (line) await logActivity(line.id, 'API_DELETE_EXPENSE', line.text);
      }
      return { status: 200, body: { success: true, message: result.message, deleted: before, account } };
    }

    default:
      return refuse(404, 'Unknown action');
  }
}
