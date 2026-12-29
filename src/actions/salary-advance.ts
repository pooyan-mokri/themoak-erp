'use server';

import { prisma } from '@/lib/prisma';
import { TransactionType, ActionState, ActionResult } from '@/lib/types';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { balanceEffect, inAccountCurrency } from '@/lib/balance-reconciliation';
import { checkPermission, getCurrentRole, requirePermission } from '@/lib/access';
import { userMessage } from '@/lib/action-error';
import { logActivity } from '@/lib/activity-log';
import { toLatinDigits } from '@/lib/digits';
import { DUPLICATE_REQUEST_MESSAGE, isDuplicateRequest, readRequestId } from '@/lib/request-id';
import { readEntryDate } from '@/lib/entry-date';
import { bankCheckLock } from '@/lib/bank-check-lock';
import { INVALID_RECEIPT_MESSAGE, isReceiptRef, readReceiptRef } from '@/lib/receipt-ref';
import { deleteReceiptFile } from '@/lib/receipt-storage';
import { auth } from '@/auth';

/**
 * Salary advances (مساعده): part of an employee's pay for a month, handed over
 * before the payslip.
 *
 * The cash leaves the account at once, as a 'Salary' EXPENSE row: it is salary,
 * only paid early, so the profit and loss counts it as salary. The payslip of
 * its period then takes it off the net pay (Payroll.advances), so the month is
 * not paid twice:
 *  - if that payslip is already recorded, the advance comes off it here, and is
 *    refused when the payslip has less than that left to pay;
 *  - otherwise it waits (OPEN) and createPayroll takes it off the first payslip
 *    of its period or later (src/actions/payroll.ts).
 * An advance not yet taken off a payslip can be cancelled (admin): its money
 * comes back to the account. Its document (a signed request, a transfer
 * receipt) is the receipt on its money row (src/lib/receipt-ref.ts): given with
 * the form, or attached later from the list (src/actions/receipts.ts).
 */

/** A submission already booked under this id (src/lib/request-id.ts). */
async function alreadyBooked(client: any, requestId: string | null): Promise<boolean> {
  return !!requestId && !!(await client.transaction.findUnique({ where: { clientRequestId: requestId }, select: { id: true } }));
}

const AdvanceSchema = z.object({
  employeeId: z.string().min(1, 'کارمند الزامی است'),
  amount: z.coerce.number().min(1, 'مبلغ باید بیشتر از صفر باشد'),
  accountId: z.string().min(1, 'حساب پرداخت الزامی است'),
  periodMonth: z.coerce.number().int().min(1).max(12, 'ماه باید بین 1 تا 12 باشد'),
  periodYear: z.coerce.number().int().min(1400, 'سال باید معتبر باشد').max(1500, 'سال باید معتبر باشد'),
  description: z.string().optional(),
  date: z.string().optional(),
});

/** A refusal meant for the user, not a crash. */
class AdvanceRefusal extends Error {}

const toman = (n: number) => `${Math.round(n).toLocaleString('fa-IR')} تومان`;

function revalidateAdvancePages() {
  revalidatePath('/dashboard/accounting/advances');
  revalidatePath('/dashboard/accounting/payroll');
  revalidatePath('/dashboard/accounting/transactions');
  revalidatePath('/dashboard/accounting/accounts');
}

export async function createSalaryAdvance(prevState: ActionState, formData: FormData): Promise<ActionResult> {
  const denied = await checkPermission('payroll.manage');
  if (denied) return denied;

  const parsed = AdvanceSchema.safeParse({
    employeeId: formData.get('employeeId'),
    // A Persian keyboard types ۰–۹, which Number cannot read (src/lib/digits.ts).
    amount: toLatinDigits(formData.get('amount')),
    accountId: formData.get('accountId'),
    periodMonth: toLatinDigits(formData.get('periodMonth')),
    periodYear: toLatinDigits(formData.get('periodYear')),
    description: formData.get('description') || undefined,
    date: formData.get('date') || undefined,
  });
  if (!parsed.success) {
    return { errors: parsed.error.flatten().fieldErrors, message: 'لطفا فیلدهای الزامی را پر کنید.', success: false };
  }
  const { employeeId, amount, accountId, periodMonth, periodYear, description, date } = parsed.data;
  const requestId = readRequestId(formData.get('requestId'));

  const when = readEntryDate(date, 'پرداخت');
  if (!when.ok) return { message: when.error, success: false };
  // An uploaded document or none (src/lib/receipt-ref.ts).
  const receiptUrl = readReceiptRef(formData.get('receiptUrl'));
  if (receiptUrl === null) return { message: INVALID_RECEIPT_MESSAGE, success: false };

  try {
    // The same submission again (a retry, a double click): it was booked once.
    if (await alreadyBooked(prisma, requestId)) return { message: DUPLICATE_REQUEST_MESSAGE, success: true };
    if (receiptUrl && (await prisma.transaction.findFirst({ where: { receiptUrl }, select: { id: true } }))) {
      return { message: 'این فایل به تراکنش دیگری وصل است؛ فایل را دوباره آپلود کنید.', success: false };
    }

    const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
    if (!employee) return { message: 'کارمند یافت نشد.', success: false };
    const account = await prisma.account.findUnique({ where: { id: accountId } });
    if (!account) return { message: 'حساب یافت نشد.', success: false };

    // The form is in Toman; the cash leaves the account in its own currency.
    const { amount: amountInAccountCurrency, rate } = await inAccountCurrency(prisma, account, amount);
    const period = `${periodYear}/${periodMonth}`;

    const outcome = await prisma.$transaction(async (tx: any) => {
      // One advance, payslip or payment for this employee at a time.
      await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${employeeId} FOR UPDATE`;
      // A copy of this submission that waited here finds it booked.
      if (await alreadyBooked(tx, requestId)) return { duplicate: true as const };

      const payer = await tx.account.findUnique({ where: { id: accountId } });
      if (Number(payer.balance) < amountInAccountCurrency) {
        throw new AdvanceRefusal(
          `موجودی حساب "${payer.name}" کافی نیست. موجودی: ${Number(payer.balance).toLocaleString('fa-IR')} ${payer.currency}`,
        );
      }

      // The payslip of that period, if it is already recorded: the advance comes off it now.
      const slip = await tx.payroll.findUnique({
        where: { employeeId_periodMonth_periodYear: { employeeId, periodMonth, periodYear } },
        select: { id: true },
      });
      let payrollId: string | null = null;
      if (slip) {
        await tx.$queryRaw`SELECT id FROM "Payroll" WHERE id = ${slip.id} FOR UPDATE`;
        const current = await tx.payroll.findUnique({ where: { id: slip.id } });
        const net = Number(current.netAmount);
        const paid = Number(current.paidAmount);
        const left = net - paid;
        if (amount > left + 0.01) {
          throw new AdvanceRefusal(
            `فیش حقوقی ${period} این کارمند ثبت شده و فقط ${toman(Math.max(0, left))} از آن پرداخت‌نشده مانده است؛ ` +
              `مساعده را برای دوره بعد ثبت کنید یا مبلغ را کمتر کنید.`,
          );
        }
        const newNet = net - amount;
        await tx.payroll.update({
          where: { id: slip.id },
          data: {
            advances: { increment: new Prisma.Decimal(amount) },
            netAmount: new Prisma.Decimal(newNet),
            status: paid >= newNet - 0.01 ? 'PAID' : paid > 0 ? 'PARTIAL' : 'PENDING',
          },
        });
        payrollId = slip.id;
      }

      const transaction = await tx.transaction.create({
        data: {
          type: TransactionType.EXPENSE,
          amount: new Prisma.Decimal(amountInAccountCurrency),
          currency: account.currency,
          rateSnapshot: new Prisma.Decimal(rate),
          amountInToman: new Prisma.Decimal(amount),
          accountId,
          category: 'Salary',
          description: description ? `مساعده - ${employee.name} - ${period}: ${description}` : `مساعده - ${employee.name} - ${period}`,
          date: when.date,
          clientRequestId: requestId ?? undefined,
          receiptUrl: receiptUrl || undefined,
        },
      });

      await tx.salaryAdvance.create({
        data: {
          employeeId,
          amount: new Prisma.Decimal(amount),
          periodMonth,
          periodYear,
          status: payrollId ? 'DEDUCTED' : 'OPEN',
          payrollId,
          accountId,
          transactionId: transaction.id,
          description: description || undefined,
          date: when.date,
        },
      });

      await tx.account.update({
        where: { id: accountId },
        data: { balance: { decrement: new Prisma.Decimal(amountInAccountCurrency) } },
      });
      return { duplicate: false as const, deducted: !!payrollId };
    });
    if (outcome.duplicate) return { message: DUPLICATE_REQUEST_MESSAGE, success: true };

    revalidateAdvancePages();
    return {
      success: true,
      message: outcome.deducted
        ? `مساعده ${toman(amount)} ثبت و از فیش حقوقی ${period} کسر شد.`
        : `مساعده ${toman(amount)} ثبت شد؛ از فیش حقوقی ${period} کسر می‌شود.`,
    };
  } catch (error: unknown) {
    if (isDuplicateRequest(error)) return { message: DUPLICATE_REQUEST_MESSAGE, success: true };
    if (error instanceof AdvanceRefusal) return { message: error.message, success: false };
    console.error('Error creating salary advance:', error);
    return { message: userMessage(error, 'خطا در ثبت مساعده.'), success: false };
  }
}

/**
 * Cancel an advance no payslip has taken off yet (admin): the money row goes
 * and its amount comes back to the account. One already on a payslip is
 * refused: the payslip's net pay counts it.
 */
export async function cancelSalaryAdvance(id: string): Promise<ActionResult> {
  if ((await getCurrentRole()) !== 'ADMIN') {
    return { success: false, message: 'دسترسی غیرمجاز — فقط مدیر سیستم می‌تواند مساعده را لغو کند.' };
  }
  try {
    const cancelled = await prisma.$transaction(async (tx: any) => {
      const locked = await tx.$queryRaw`SELECT id FROM "SalaryAdvance" WHERE id = ${id} FOR UPDATE`;
      if (locked.length === 0) throw new AdvanceRefusal('مساعده یافت نشد.');
      const advance = await tx.salaryAdvance.findUnique({ where: { id }, include: { employee: true, transaction: true } });
      if (advance.status !== 'OPEN') {
        throw new AdvanceRefusal('این مساعده از فیش حقوقی کسر شده است و دیگر لغو نمی‌شود.');
      }
      if (advance.transaction) {
        // A row a bank check confirmed stays (src/lib/bank-check-lock.ts).
        const lockedByCheck = await bankCheckLock(tx, [advance.transaction.id]);
        if (lockedByCheck) throw new AdvanceRefusal(lockedByCheck);
        await tx.account.update({
          where: { id: advance.transaction.accountId },
          data: { balance: { increment: new Prisma.Decimal(-balanceEffect(advance.transaction)) } },
        });
      }
      await tx.salaryAdvance.delete({ where: { id } });
      if (advance.transaction) await tx.transaction.delete({ where: { id: advance.transaction.id } });
      return {
        who: advance.employee.name,
        amount: Number(advance.amount),
        period: `${advance.periodYear}/${advance.periodMonth}`,
        receipt: advance.transaction?.receiptUrl as string | null | undefined,
      };
    });

    // Its document goes with it, unless another row points at the same file.
    if (isReceiptRef(cancelled.receipt) && !(await prisma.transaction.findFirst({ where: { receiptUrl: cancelled.receipt }, select: { id: true } }))) {
      try {
        await deleteReceiptFile(cancelled.receipt);
      } catch (error) {
        console.error('[SalaryAdvance] delete receipt file:', error);
      }
    }

    const session = await auth();
    await logActivity(
      session?.user?.id,
      'CANCEL_SALARY_ADVANCE',
      `مساعده ${cancelled.who} (${cancelled.period}) به مبلغ ${Math.round(cancelled.amount).toLocaleString('en-US')} تومان لغو شد.`,
    );
    revalidateAdvancePages();
    return { success: true, message: 'مساعده لغو شد و مبلغ به حساب برگشت.' };
  } catch (error: unknown) {
    if (error instanceof AdvanceRefusal) return { success: false, message: error.message };
    console.error('Error cancelling salary advance:', error);
    return { success: false, message: userMessage(error, 'خطا در لغو مساعده.') };
  }
}

/** One advance as the pages read it. */
export type SalaryAdvanceRow = {
  id: string;
  amount: number;
  periodMonth: number;
  periodYear: number;
  status: string;
  description?: string;
  date: Date;
  /** Its money row, and the document attached to it. */
  transactionId: string | null;
  receiptUrl: string | null;
  employee: { id: string; name: string; salary: number };
  account: { id: string; name: string; currency: string };
  payroll: { id: string; periodMonth: number; periodYear: number } | null;
};

export async function getSalaryAdvances(): Promise<SalaryAdvanceRow[]> {
  await requirePermission('payroll.view');
  try {
    const advances = await prisma.salaryAdvance.findMany({
      include: {
        employee: { select: { id: true, name: true, salary: true } },
        account: { select: { id: true, name: true, currency: true } },
        payroll: { select: { id: true, periodMonth: true, periodYear: true } },
        transaction: { select: { id: true, receiptUrl: true } },
      },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    });
    return advances.map((a: any) => ({
      id: a.id,
      amount: Number(a.amount),
      periodMonth: a.periodMonth,
      periodYear: a.periodYear,
      status: a.status,
      description: a.description ?? undefined,
      date: a.date,
      transactionId: a.transaction?.id ?? null,
      receiptUrl: a.transaction?.receiptUrl ?? null,
      employee: { id: a.employee.id, name: a.employee.name, salary: Number(a.employee.salary) },
      account: { id: a.account.id, name: a.account.name, currency: a.account.currency },
      payroll: a.payroll ? { id: a.payroll.id, periodMonth: a.payroll.periodMonth, periodYear: a.payroll.periodYear } : null,
    }));
  } catch (error) {
    console.error('Error fetching salary advances:', error);
    return [];
  }
}
