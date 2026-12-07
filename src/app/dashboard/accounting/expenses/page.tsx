
import { getAccounts } from '@/actions/accounting';
import { ExpenseList } from '@/components/accounting/expense-list';
import { prisma } from '@/lib/prisma';
import { getCurrentRole, hasPermission, requireRouteAccess } from '@/lib/access';
import { can } from '@/lib/permissions';
import { isDay, tehranDayEnd, tehranDayStart } from '@/lib/tehran-day';

/** Without a period the list shows the last three months, as the journal does; «همهٔ تاریخچه» asks for everything. */
const DEFAULT_MONTHS = 3;
/** The most rows one period sends to the browser; a longer period is narrowed by its dates. */
const MAX_ROWS = 3000;

type Range = { from?: string; to?: string };

// COGS and gift rows are valued at product cost (the same rule as getTransactions).
const COST_CATEGORIES = ['COGS', 'Marketing - Gift', 'Marketing/Gift'];

async function getExpenses(range: Range) {
  try {
    // A period of calendar days is Tehran's days (src/lib/tehran-day.ts), «to» included whole.
    const from = range.from && isDay(range.from) ? tehranDayStart(range.from) : undefined;
    const to = range.to && isDay(range.to) ? tehranDayEnd(range.to) : undefined;
    const canSeeCost = await hasPermission('cost.view');
    const expenses = await prisma.transaction.findMany({
      where: {
        type: 'EXPENSE',
        ...(from || to ? { date: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
        // Exclude purchase-related expenses, payroll, and other non-expense transactions
        // Only show actual expenses (marketing, office, rent, etc.)
        NOT: {
          OR: [
            { purchasePayment: { isNot: null } },
            { PayrollPayment: { isNot: null } },
            { SalaryAdvance: { isNot: null } },
            { LoanPayment: { isNot: null } },
            { ShareholderWithdrawal: { isNot: null } },
          ]
        }
      },
      include: {
        account: true,
        employee: true,
        marketingGift: { select: { id: true } },
      },
      orderBy: { date: 'desc' },
      take: MAX_ROWS,
    });

    // The row stays listed; a role without cost.view gets no amount for a COGS or gift row.
    const hidesCost = (expense: any) =>
      !canSeeCost && (COST_CATEGORIES.includes(expense.category ?? '') || !!expense.marketingGift);

    return expenses.map((expense: any) => ({
      ...expense,
      amount: hidesCost(expense) ? null : Number(expense.amount),
      amountInToman: hidesCost(expense) ? null : Number(expense.amountInToman),
      rateSnapshot: Number(expense.rateSnapshot),
      description: expense.description ?? undefined,
      category: expense.category ?? undefined,
      accountId: expense.accountId ?? undefined,
      projectId: expense.projectId ?? undefined,
      employeeId: expense.employeeId ?? undefined,
      shareholderId: expense.shareholderId ?? undefined,
      receiptUrl: expense.receiptUrl ?? undefined,
      wooId: expense.wooId ?? undefined,
      wooStatus: expense.wooStatus ?? undefined,
      account: expense.account ? {
        ...expense.account,
        balance: Number(expense.account.balance),
      } : undefined,
      employee: expense.employee ? {
        ...expense.employee,
        salary: Number(expense.employee.salary),
        userId: expense.employee.userId ?? undefined,
        nationalId: expense.employee.nationalId ?? undefined,
        phone: expense.employee.phone ?? undefined,
        email: expense.employee.email ?? undefined,
        address: expense.employee.address ?? undefined,
        position: expense.employee.position ?? undefined,
        hireDate: expense.employee.hireDate ?? undefined,
      } : undefined,
    }));
  } catch (error) {
    console.error('Error fetching expenses:', error);
    return [];
  }
}

export default async function ExpensesPage({
  searchParams,
}: {
  searchParams?: Promise<{ from?: string; to?: string; all?: string }>;
} = {}) {
  await requireRouteAccess('/dashboard/accounting');
  const { from, to, all } = (await searchParams) ?? {};
  const defaultFrom = new Date();
  defaultFrom.setMonth(defaultFrom.getMonth() - DEFAULT_MONTHS);
  const range: Range = all === '1' ? {} : { from: from ?? (to ? undefined : defaultFrom.toISOString().slice(0, 10)), to };

  const [accounts, expenses, role] = await Promise.all([getAccounts(), getExpenses(range), getCurrentRole()]);

  return (
    <ExpenseList
      expenses={expenses}
      isAdmin={role === 'ADMIN'}
      canRecord={can(role, 'finance.manage')}
      accounts={accounts}
      range={{ from: range.from, to: range.to, all: all === '1' }}
      truncated={expenses.length >= MAX_ROWS}
      maxRows={MAX_ROWS}
    />
  );
}
