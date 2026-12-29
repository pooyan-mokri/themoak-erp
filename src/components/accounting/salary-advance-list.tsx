'use client';

import { useMemo, useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { HandCoins, Plus, Search, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { PageHeader } from '@/components/layout/page-header';
import { KpiCard } from '@/components/dashboard/kpi-card';
import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportColumn } from '@/lib/list-export';
import { cn } from '@/lib/utils';
import { formatJalaliDate } from '@/lib/date-utils';
import { cancelSalaryAdvance } from '@/actions/salary-advance';
import { SalaryAdvanceForm } from './salary-advance-form';
import { TransactionReceipt } from './transaction-receipt';
import { currentPeriod, periodLabel } from './payroll-periods';
import { fa } from './finance-bits';

export interface SalaryAdvance {
  id: string;
  amount: number;
  periodMonth: number;
  periodYear: number;
  status: string;
  description?: string;
  date: Date | string;
  transactionId: string | null;
  receiptUrl: string | null;
  employee: { id: string; name: string; salary: number };
  account: { id: string; name: string; currency: string };
  payroll: { id: string; periodMonth: number; periodYear: number } | null;
}

interface SalaryAdvanceListProps {
  advances: SalaryAdvance[];
  employees: Array<{ id: string; name: string; salary: number }>;
  accounts: Array<{ id: string; name: string; currency: string; cardNumber?: string | null }>;
  /** May pay advances (payroll.manage). */
  canManage?: boolean;
  /** May cancel an advance not yet taken off a payslip, and replace its document (admin). */
  isAdmin?: boolean;
  /** May attach a document to an advance that has none (finance.manage, as src/actions/receipts.ts checks). */
  canAttach?: boolean;
}

const VIEWS = [
  { id: 'all', label: 'همه', match: () => true },
  { id: 'open', label: 'در انتظار کسر', match: (a: SalaryAdvance) => a.status === 'OPEN' },
  { id: 'deducted', label: 'کسرشده از حقوق', match: (a: SalaryAdvance) => a.status === 'DEDUCTED' },
] as const;

function statusOf(a: SalaryAdvance): { label: string; tone: string } {
  if (a.status === 'DEDUCTED') return { label: 'کسر شد', tone: 'bg-success-soft text-success' };
  return { label: 'در انتظار فیش', tone: 'bg-warning-soft text-warning' };
}

/** مساعده: salary advances paid to employees, and which payslip took each off. */
export function SalaryAdvanceList({
  advances,
  employees,
  accounts,
  canManage = false,
  isAdmin = false,
  canAttach = false,
}: SalaryAdvanceListProps) {
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const [view, setView] = useState<(typeof VIEWS)[number]['id']>('all');
  const [query, setQuery] = useState('');
  const [cancelling, startCancelling] = useTransition();

  const { year, month } = currentPeriod();
  const open = advances.filter((a) => a.status === 'OPEN');
  const thisMonth = advances.filter((a) => a.periodYear === year && a.periodMonth === month);
  const sum = (list: SalaryAdvance[]) => list.reduce((total, a) => total + a.amount, 0);

  // What each employee already has in advances per payslip month, for the form's hint.
  const advancedByPeriod = useMemo(() => {
    const map: Record<string, Record<string, number>> = {};
    for (const a of advances) {
      const key = `${a.periodYear}-${a.periodMonth}`;
      map[a.employee.id] ??= {};
      map[a.employee.id][key] = (map[a.employee.id][key] ?? 0) + a.amount;
    }
    return map;
  }, [advances]);

  const current = VIEWS.find((v) => v.id === view) ?? VIEWS[0];
  const q = query.trim();
  const rows = advances.filter(
    (a) => current.match(a) && (!q || a.employee.name.includes(q) || (a.description ?? '').includes(q)),
  );

  const exportColumns: ExportColumn<SalaryAdvance>[] = [
    { header: 'کارمند', value: (a) => a.employee.name },
    { header: 'توضیحات', value: (a) => a.description },
    { header: 'تاریخ پرداخت', value: (a) => a.date, kind: 'date' },
    { header: 'مبلغ (تومان)', value: (a) => a.amount, kind: 'money' },
    {
      header: 'کسر از حقوق',
      value: (a) => periodLabel(a.payroll?.periodYear ?? a.periodYear, a.payroll?.periodMonth ?? a.periodMonth),
    },
    { header: 'حساب', value: (a) => a.account.name },
    { header: 'وضعیت', value: (a) => statusOf(a).label },
  ];

  const cancel = (a: SalaryAdvance) => {
    if (!window.confirm(`مساعده ${fa(a.amount)} تومانی ${a.employee.name} لغو شود؟ مبلغ به حساب «${a.account.name}» برمی‌گردد.`)) return;
    startCancelling(async () => {
      const result = await cancelSalaryAdvance(a.id);
      if (result.success) {
        toast.success(result.message);
        router.refresh();
      } else {
        toast.error(result.message);
      }
    });
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="مساعده"
        description={`${fa(advances.length)} مساعده · ${fa(open.length)} در انتظار کسر از حقوق`}
        actions={
          <>
            <Button variant="outline" asChild>
              <Link href="/dashboard/accounting/payroll">حقوق و دستمزد</Link>
            </Button>
            {canManage && (
              <Button onClick={() => setAdding(true)}>
                <Plus className="h-4 w-4" />
                مساعده جدید
              </Button>
            )}
          </>
        }
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <KpiCard
          label="در انتظار کسر"
          icon={HandCoins}
          value={open.length ? fa(sum(open)) : '—'}
          unit={open.length ? 'تومان' : undefined}
          note={`${fa(open.length)} مساعده · ${fa(new Set(open.map((a) => a.employee.id)).size)} کارمند`}
        />
        <KpiCard
          label={`مساعده‌های ${periodLabel(year, month)}`}
          value={thisMonth.length ? fa(sum(thisMonth)) : '—'}
          unit={thisMonth.length ? 'تومان' : undefined}
          note={`${fa(thisMonth.length)} مساعده`}
        />
        <KpiCard
          label="کل پرداخت‌شده"
          value={advances.length ? fa(sum(advances)) : '—'}
          unit={advances.length ? 'تومان' : undefined}
          note={`${fa(advances.length - open.length)} مورد از حقوق کسر شده`}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            type="button"
            onClick={() => setView(v.id)}
            className={cn(
              'inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[12.5px] transition-colors duration-150',
              view === v.id ? 'border-foreground bg-foreground text-white' : 'bg-card hover:border-foreground/40',
            )}
          >
            {v.label}
            <span className="font-mono text-[11px] opacity-70">{fa(advances.filter(v.match).length)}</span>
          </button>
        ))}
        <div className="flex-1" />
        <ExportMenu
          title="مساعده"
          subtitle={[view === 'all' ? '' : current.label, q ? `جستجو: ${q}` : ''].filter(Boolean).join(' — ') || undefined}
          columns={exportColumns}
          rows={rows}
        />
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute start-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="نام کارمند یا توضیحات" className="ps-8" />
        </div>
      </div>

      <div className="overflow-hidden rounded-lg border bg-card">
        <div className="overflow-x-auto">
          <table className="w-full text-[13.5px]">
            <thead>
              <tr className="border-b">
                <th className="h-9 bg-secondary px-4 text-start text-xs font-normal text-muted-foreground">کارمند</th>
                <th className="h-9 bg-secondary px-3 text-start text-xs font-normal text-muted-foreground">تاریخ پرداخت</th>
                <th className="h-9 bg-secondary px-3 text-end text-xs font-normal text-muted-foreground">مبلغ (تومان)</th>
                <th className="h-9 bg-secondary px-3 text-start text-xs font-normal text-muted-foreground">کسر از حقوق</th>
                <th className="h-9 bg-secondary px-3 text-start text-xs font-normal text-muted-foreground">حساب</th>
                <th className="h-9 bg-secondary px-3 text-start text-xs font-normal text-muted-foreground">وضعیت</th>
                <th className="h-9 bg-secondary px-3 text-start text-xs font-normal text-muted-foreground">سند</th>
                {isAdmin && <th className="h-9 bg-secondary px-3" />}
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={8} className="h-24 px-4 text-center text-[13px] text-muted-foreground">
                    {advances.length === 0
                      ? `هنوز مساعده‌ای ثبت نشده است.${canManage ? ' با «مساعده جدید» مبلغ، کارمند و ماه کسر را ثبت کنید.' : ''}`
                      : 'مساعده‌ای در این نما نیست.'}
                  </td>
                </tr>
              )}
              {rows.map((a) => {
                const status = statusOf(a);
                const slip = a.payroll ?? { periodYear: a.periodYear, periodMonth: a.periodMonth };
                return (
                  <tr key={a.id} className="h-11 border-b transition-colors duration-150 last:border-0 hover:bg-brand/[.04]">
                    <td className="px-4">
                      <div className="font-medium">{a.employee.name}</div>
                      {a.description && <div className="max-w-[260px] truncate text-[11.5px] text-muted-foreground">{a.description}</div>}
                    </td>
                    <td className="whitespace-nowrap px-3 tabular-nums text-muted-foreground">{formatJalaliDate(a.date)}</td>
                    <td className="px-3 text-end font-medium tabular-nums">{fa(a.amount)}</td>
                    <td className="whitespace-nowrap px-3">{periodLabel(slip.periodYear, slip.periodMonth)}</td>
                    <td className="max-w-[160px] truncate px-3 text-muted-foreground">{a.account.name}</td>
                    <td className="px-3">
                      <span className={cn('whitespace-nowrap rounded-full px-2 py-0.5 text-[11.5px]', status.tone)}>{status.label}</span>
                    </td>
                    <td className="px-2">
                      {a.transactionId ? (
                        <TransactionReceipt
                          transactionId={a.transactionId}
                          receiptUrl={a.receiptUrl}
                          canAttach={canAttach}
                          canReplace={isAdmin}
                        />
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                    {isAdmin && (
                      <td className="px-3 text-end">
                        {a.status === 'OPEN' && (
                          <Button variant="ghost" size="sm" disabled={cancelling} onClick={() => cancel(a)} title="لغو مساعده">
                            <Trash2 className="h-4 w-4" />
                            لغو
                          </Button>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {canManage && (
        <Dialog open={adding} onOpenChange={setAdding}>
          <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
            <DialogHeader>
              <DialogTitle>ثبت مساعده</DialogTitle>
            </DialogHeader>
            {adding && (
              <SalaryAdvanceForm
                employees={employees}
                accounts={accounts}
                advancedByPeriod={advancedByPeriod}
                onSuccess={() => {
                  setAdding(false);
                  router.refresh();
                }}
              />
            )}
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
