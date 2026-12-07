import { getSalaryAdvances } from '@/actions/salary-advance';
import { getEmployees } from '@/actions/employee';
import { getAccounts } from '@/actions/accounting';
import { SalaryAdvanceList } from '@/components/accounting/salary-advance-list';
import { getCurrentRole, hasPermission, requireRouteAccess } from '@/lib/access';

/** مساعده: پیش‌پرداخت حقوق کارمندان، که از فیش حقوقی ماه انتخاب‌شده کسر می‌شود؛ ثبت برای payroll.manage، لغو فقط برای مدیر. */
export default async function SalaryAdvancesPage() {
  await requireRouteAccess('/dashboard/accounting/advances');
  const [advances, employees, accounts, canManage, role] = await Promise.all([
    getSalaryAdvances(),
    getEmployees(),
    getAccounts(),
    hasPermission('payroll.manage'),
    getCurrentRole(),
  ]);

  return (
    <SalaryAdvanceList
      advances={advances}
      employees={employees.map((e: any) => ({ id: e.id, name: e.name, salary: Number(e.salary) }))}
      accounts={accounts}
      canManage={canManage}
      isAdmin={role === 'ADMIN'}
    />
  );
}
