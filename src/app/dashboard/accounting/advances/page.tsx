import { getSalaryAdvances } from '@/actions/salary-advance';
import { getEmployees } from '@/actions/employee';
import { getAccounts } from '@/actions/accounting';
import { SalaryAdvanceList } from '@/components/accounting/salary-advance-list';
import { getCurrentRole, hasPermission, requireRouteAccess } from '@/lib/access';

/** مساعده: پیش‌پرداخت حقوق کارمندان، که از فیش حقوقی ماه انتخاب‌شده کسر می‌شود؛ ثبت برای payroll.manage، پیوست سند بعدی برای finance.manage، لغو فقط برای مدیر. */
export default async function SalaryAdvancesPage() {
  await requireRouteAccess('/dashboard/accounting/advances');
  const [advances, employees, accounts, canManage, canAttach, role] = await Promise.all([
    getSalaryAdvances(),
    getEmployees(),
    getAccounts(),
    hasPermission('payroll.manage'),
    // Who may attach a document afterwards, as src/actions/receipts.ts checks.
    hasPermission('finance.manage'),
    getCurrentRole(),
  ]);

  return (
    <SalaryAdvanceList
      advances={advances}
      employees={employees.map((e: any) => ({ id: e.id, name: e.name, salary: Number(e.salary) }))}
      accounts={accounts}
      canManage={canManage}
      isAdmin={role === 'ADMIN'}
      canAttach={canAttach}
    />
  );
}
