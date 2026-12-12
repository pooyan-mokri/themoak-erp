'use client';

import { useEffect, useMemo, useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowDown, ArrowUp, ArrowUpDown, Plus, Search, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { accountLabel } from '@/lib/account-label';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { JalaliDatePicker } from '@/components/ui/jalali-date-picker';
import { PageHeader } from '@/components/layout/page-header';
import { KpiCard } from '@/components/dashboard/kpi-card';
import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportColumn } from '@/lib/list-export';
import { deleteExpense } from '@/actions/accounting';
import { categoryLabel as categoryName } from '@/lib/category-labels';
import { formatJalaliDate, getStartOfJalaliYear } from '@/lib/date-utils';
import { toLatinDigits } from '@/lib/digits';
import { cn } from '@/lib/utils';
import { currencyName } from './amount-words';
import { ExpenseEditDialog } from './expense-edit-dialog';

interface Expense {
  id: string;
  date: Date;
  description?: string;
  amount: any;
  amountInToman?: any;
  currency: string;
  category?: string;
  accountId?: string;
  employeeId?: string;
  account?: { name: string };
  employee?: { name: string };
}

interface Account {
  id: string;
  name: string;
  currency?: string;
  cardNumber?: string | null;
}

export type ExpenseRange = { from?: string; to?: string; all: boolean };

const PAGE_SIZE = 50;
const fa = (n: number) => new Intl.NumberFormat('fa-IR', { maximumFractionDigits: 2 }).format(n);

/**
 * Rows the ERP books by itself with a sale or an exchange: cost of goods sold,
 * a partner's commission, a currency exchange leg. There is one for nearly
 * every sale, so they get a view of their own instead of burying what was
 * actually paid.
 */
const AUTOMATIC = ['COGS', 'CONSIGNMENT_COMMISSION', 'Currency Exchange'];
const isAutomatic = (expense: Expense) => AUTOMATIC.includes(expense.category ?? '');

const VIEWS = [
  { id: 'paid', label: 'هزینه‌ها', match: (e: Expense) => !isAutomatic(e) },
  { id: 'automatic', label: 'اسناد خودکار', match: isAutomatic },
  { id: 'all', label: 'همه', match: () => true },
] as const;

type SortField = 'date' | 'amount' | 'description';

/**
 * Every recorded expense of a period, a page at a time. The period is read
 * from the address (the server fetches it), so an old expense is found by
 * asking for its period, not only if it is among the newest rows.
 */
export function ExpenseList({
  expenses,
  isAdmin = false,
  canRecord = false,
  accounts = [],
  range = { all: false },
  truncated = false,
  maxRows = 0,
}: {
  expenses: Expense[];
  isAdmin?: boolean;
  canRecord?: boolean;
  accounts?: Account[];
  range?: ExpenseRange;
  truncated?: boolean;
  maxRows?: number;
}) {
  const router = useRouter();
  const [loading, startNavigation] = useTransition();
  const [fromDate, setFromDate] = useState<Date | undefined>(range.from ? new Date(range.from) : undefined);
  const [toDate, setToDate] = useState<Date | undefined>(range.to ? new Date(range.to) : undefined);
  const [view, setView] = useState<(typeof VIEWS)[number]['id']>('paid');
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [accountFilter, setAccountFilter] = useState('all');
  const [sortBy, setSortBy] = useState<SortField>('date');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(0);

  const iso = (date: Date | undefined) =>
    date ? new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10) : undefined;
  const askFor = (next: { from?: Date; to?: Date; all?: boolean }) => {
    const params = new URLSearchParams();
    if (next.all) params.set('all', '1');
    else {
      const start = iso(next.from);
      const end = iso(next.to);
      if (start) params.set('from', start);
      if (end) params.set('to', end);
    }
    startNavigation(() => router.push(`/dashboard/accounting/expenses${params.size ? `?${params}` : ''}`));
  };
  const choosePeriod = (from: Date | undefined, to: Date | undefined, all = false) => {
    setFromDate(from);
    setToDate(to);
    askFor({ from, to, all });
  };

  const inView = useMemo(() => expenses.filter(VIEWS.find((v) => v.id === view)!.match), [expenses, view]);
  const categories = useMemo(
    () => Array.from(new Set(inView.map((e) => e.category).filter(Boolean) as string[])).sort(),
    [inView],
  );
  const usedAccounts = useMemo(() => {
    const ids = new Set(inView.map((e) => e.accountId).filter(Boolean));
    return accounts.filter((a) => ids.has(a.id));
  }, [inView, accounts]);

  const filtered = useMemo(() => {
    const query = toLatinDigits(searchQuery.trim().toLowerCase()).replace(/[,٬]/g, '');
    const rows = inView.filter((expense) => {
      if (categoryFilter !== 'all' && expense.category !== categoryFilter) return false;
      if (accountFilter !== 'all' && expense.accountId !== accountFilter) return false;
      if (!query) return true;
      // Words in the description, account, person or category; or the amount, typed in either script.
      return [
        expense.description,
        expense.account?.name,
        expense.employee?.name,
        expense.category,
        expense.category ? categoryName(expense.category) : '',
        expense.amount == null ? '' : String(Number(expense.amount)),
      ].some((text) => toLatinDigits((text ?? '').toLowerCase()).includes(query));
    });
    rows.sort((a, b) => {
      const order =
        sortBy === 'date' ? new Date(a.date).getTime() - new Date(b.date).getTime()
        : sortBy === 'amount' ? Number(a.amountInToman ?? a.amount ?? 0) - Number(b.amountInToman ?? b.amount ?? 0)
        : (a.description || '').localeCompare(b.description || '', 'fa');
      return sortOrder === 'asc' ? order : -order;
    });
    return rows;
  }, [inView, searchQuery, categoryFilter, accountFilter, sortBy, sortOrder]);

  // A new filter or period starts again from the first page.
  useEffect(() => setPage(0), [view, searchQuery, categoryFilter, accountFilter, sortBy, sortOrder, expenses]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const shown = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  // In Toman, so different currencies add up; a cost amount withheld from this role is left out.
  const total = filtered.reduce((sum, e) => sum + (e.amountInToman == null ? 0 : Number(e.amountInToman)), 0);
  const withheld = filtered.some((e) => e.amount == null);
  const filtering = !!searchQuery || categoryFilter !== 'all' || accountFilter !== 'all';

  const period =
    range.all ? 'همهٔ تاریخچه'
    : fromDate && toDate ? `از ${formatJalaliDate(fromDate)} تا ${formatJalaliDate(toDate)}`
    : fromDate ? `از ${formatJalaliDate(fromDate)} تا امروز`
    : toDate ? `تا ${formatJalaliDate(toDate)}`
    : 'همهٔ تاریخچه';

  // Every row the view, filters and search leave, all pages.
  const exportColumns: ExportColumn<Expense>[] = [
    { header: 'تاریخ', value: (e) => e.date, kind: 'date' },
    { header: 'شرح', value: (e) => e.description },
    { header: 'دسته', value: (e) => (e.category ? categoryName(e.category) : '') },
    { header: 'حساب', value: (e) => e.account?.name ?? (e.employee ? `حساب شخصی: ${e.employee.name}` : '') },
    { header: 'مبلغ', value: (e) => (e.amount == null ? null : Number(e.amount)), kind: 'number' },
    { header: 'ارز', value: (e) => currencyName(e.currency) },
    { header: 'مبلغ (تومان)', value: (e) => (e.amountInToman == null ? null : Math.round(Number(e.amountInToman))), kind: 'money' },
  ];
  const exportSubtitle = [
    period,
    VIEWS.find((v) => v.id === view)!.label,
    categoryFilter !== 'all' ? `دسته: ${categoryName(categoryFilter)}` : '',
    accountFilter !== 'all' ? `حساب: ${accounts.find((a) => a.id === accountFilter)?.name ?? ''}` : '',
    searchQuery.trim() ? `جستجو: ${searchQuery.trim()}` : '',
  ].filter(Boolean).join(' — ');

  const handleSort = (field: SortField) => {
    if (sortBy === field) setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc');
    else {
      setSortBy(field);
      setSortOrder('desc');
    }
  };
  const sortHead = (field: SortField, label: string) => (
    <button type="button" className="inline-flex items-center gap-1" onClick={() => handleSort(field)}>
      {label}
      {sortBy === field ? (
        sortOrder === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />
      ) : (
        <ArrowUpDown className="h-3 w-3 opacity-50" />
      )}
    </button>
  );

  const handleDelete = async (id: string) => {
    const result = await deleteExpense(id);
    if (result.success) {
      toast.success(result.message);
      router.refresh();
    } else {
      toast.error(result.message);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="هزینه‌ها"
        description={`${period} · ${fa(filtered.length)} سند`}
        actions={
          <>
            <ExportMenu title="هزینه‌ها" subtitle={exportSubtitle} columns={exportColumns} rows={filtered} />
            {canRecord && (
              <Button asChild>
                <Link href="/dashboard/accounting/expenses/new">
                  <Plus className="h-4 w-4" />
                  هزینه جدید
                </Link>
              </Button>
            )}
          </>
        }
      />

      {/* The period, read from the address */}
      <div className="space-y-3 rounded-lg border bg-card p-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-full sm:w-44">
            <JalaliDatePicker
              name="expensesFrom"
              label="از تاریخ"
              key={`from-${range.from ?? 'none'}`}
              defaultValue={fromDate}
              onChange={(date) => choosePeriod(date, toDate)}
              placeholder="ابتدای دوره"
            />
          </div>
          <div className="w-full sm:w-44">
            <JalaliDatePicker
              name="expensesTo"
              label="تا تاریخ"
              key={`to-${range.to ?? 'none'}`}
              defaultValue={toDate}
              onChange={(date) => choosePeriod(fromDate, date)}
              placeholder="انتهای دوره"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[12.5px] sm:ms-auto">
            <span className="text-muted-foreground">دورهٔ آماده:</span>
            <Button variant="outline" size="sm" onClick={() => choosePeriod(undefined, undefined)}>
              ۳ ماه اخیر
            </Button>
            <Button variant="outline" size="sm" onClick={() => choosePeriod(getStartOfJalaliYear(), undefined)}>
              از ابتدای امسال
            </Button>
            <Button variant={range.all ? 'default' : 'outline'} size="sm" onClick={() => choosePeriod(undefined, undefined, true)}>
              همهٔ تاریخچه
            </Button>
            {loading && <span className="text-muted-foreground">در حال خواندن…</span>}
          </div>
        </div>
        {truncated && (
          <p className="rounded-md bg-warning-soft px-3 py-2 text-[12.5px] text-warning">
            فقط {maxRows.toLocaleString('fa-IR')} سند آخر این بازه خوانده شد؛ برای دیدن قدیمی‌ترها بازه را کوچک‌تر کنید.
          </p>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <KpiCard label="تعداد اسناد" value={fa(filtered.length)} note={filtering ? `از ${fa(inView.length)} سند این دوره` : 'همهٔ این دوره'} />
        <KpiCard label="جمع" value={fa(Math.round(total))} unit="تومان" note={withheld ? 'بدون مبالغ پنهان' : undefined} />
        <KpiCard
          label="میانگین هر سند"
          value={fa(filtered.length ? Math.round(total / filtered.length) : 0)}
          unit="تومان"
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            type="button"
            onClick={() => {
              setView(v.id);
              setCategoryFilter('all');
              setAccountFilter('all');
            }}
            className={cn(
              'rounded-full border px-3 py-1 text-[12.5px]',
              view === v.id ? 'border-foreground bg-foreground text-background' : 'bg-card text-muted-foreground hover:text-foreground',
            )}
          >
            {v.label} <span className="font-mono text-[11px] opacity-70">{fa(expenses.filter(v.match).length)}</span>
          </button>
        ))}
      </div>

      <div className="flex flex-col gap-3 sm:flex-row">
        <div className="relative flex-1">
          <Search className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="جستجو در شرح، حساب، شخص، دسته یا مبلغ…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pr-9"
          />
        </div>
        <Select value={accountFilter} onValueChange={setAccountFilter}>
          <SelectTrigger className="w-full sm:w-[200px]">
            <SelectValue placeholder="همهٔ حساب‌ها" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">همهٔ حساب‌ها</SelectItem>
            {usedAccounts.map((a) => (
              <SelectItem key={a.id} value={a.id}>{accountLabel(a)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={categoryFilter} onValueChange={setCategoryFilter}>
          <SelectTrigger className="w-full sm:w-[200px]">
            <SelectValue placeholder="همهٔ دسته‌ها" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">همهٔ دسته‌ها</SelectItem>
            {categories.map((cat) => (
              <SelectItem key={cat} value={cat}>{categoryName(cat)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        {filtering && (
          <Button
            variant="ghost"
            onClick={() => {
              setSearchQuery('');
              setCategoryFilter('all');
              setAccountFilter('all');
            }}
          >
            <X className="h-4 w-4" />
            حذف فیلترها
          </Button>
        )}
      </div>

      <div className="overflow-hidden rounded-lg border bg-card">
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead className="border-b bg-muted/40 text-[12px] text-muted-foreground">
              <tr>
                <th className="whitespace-nowrap px-3 py-2 text-start font-medium">{sortHead('date', 'تاریخ')}</th>
                <th className="px-3 py-2 text-start font-medium">{sortHead('description', 'شرح')}</th>
                <th className="px-3 py-2 text-start font-medium">دسته</th>
                <th className="px-3 py-2 text-start font-medium">حساب</th>
                <th className="whitespace-nowrap px-3 py-2 text-end font-medium">{sortHead('amount', 'مبلغ')}</th>
                {isAdmin && <th className="px-3 py-2 text-end font-medium">عملیات</th>}
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 ? (
                <tr>
                  <td colSpan={isAdmin ? 6 : 5} className="px-3 py-10 text-center text-muted-foreground">
                    {filtering
                      ? 'هزینه‌ای با این فیلترها در این دوره نیست.'
                      : 'در این دوره هزینه‌ای ثبت نشده است. دورهٔ دیگری را انتخاب کنید یا «همهٔ تاریخچه» را ببینید.'}
                  </td>
                </tr>
              ) : (
                shown.map((expense) => (
                  <tr key={expense.id} className="border-b last:border-0 hover:bg-muted/30">
                    <td className="whitespace-nowrap px-3 py-2 tabular-nums">{formatJalaliDate(expense.date)}</td>
                    <td className="min-w-[220px] max-w-[420px] px-3 py-2">
                      <span className="line-clamp-2" title={expense.description || ''}>{expense.description || '—'}</span>
                    </td>
                    <td className="px-3 py-2">
                      {expense.category ? (
                        <span className="whitespace-nowrap rounded-full bg-muted px-2 py-0.5 text-[11.5px]">{categoryName(expense.category)}</span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      {expense.account ? (
                        expense.account.name
                      ) : expense.employee ? (
                        <span className="text-muted-foreground">حساب شخصی: {expense.employee.name}</span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-end tabular-nums">
                      {expense.amount == null ? (
                        <span className="text-muted-foreground">—</span>
                      ) : (
                        <div className="flex flex-col items-end">
                          <span>
                            {fa(Number(expense.amount))}
                            <span className="ms-1 text-[11px] text-muted-foreground">{currencyName(expense.currency)}</span>
                          </span>
                          {expense.currency !== 'TOMAN' && expense.amountInToman != null && (
                            <span className="text-[11.5px] text-muted-foreground">({fa(Math.round(Number(expense.amountInToman)))} تومان)</span>
                          )}
                        </div>
                      )}
                    </td>
                    {isAdmin && (
                      <td className="px-3 py-1 text-end">
                        {/* A withheld cost amount cannot be edited blind. */}
                        {expense.amount != null && (
                          <div className="flex justify-end gap-1">
                            <ExpenseEditDialog expense={expense} accounts={accounts} />
                            <AlertDialog>
                              <AlertDialogTrigger asChild>
                                <Button variant="ghost" size="icon" className="text-red-500 hover:bg-red-50 hover:text-red-600">
                                  <Trash2 className="h-4 w-4" />
                                </Button>
                              </AlertDialogTrigger>
                              <AlertDialogContent>
                                <AlertDialogHeader>
                                  <AlertDialogTitle>حذف هزینه</AlertDialogTitle>
                                  <AlertDialogDescription>
                                    آیا از حذف این هزینه اطمینان دارید؟ موجودی حساب مربوطه به‌صورت خودکار اصلاح می‌شود. این عملیات قابل بازگشت نیست.
                                  </AlertDialogDescription>
                                </AlertDialogHeader>
                                <AlertDialogFooter>
                                  <AlertDialogCancel>انصراف</AlertDialogCancel>
                                  <AlertDialogAction onClick={() => handleDelete(expense.id)} className="bg-red-600 hover:bg-red-700">
                                    حذف
                                  </AlertDialogAction>
                                </AlertDialogFooter>
                              </AlertDialogContent>
                            </AlertDialog>
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {pages > 1 && (
          <div className="flex items-center justify-between border-t px-3 py-2 text-[12.5px] text-muted-foreground">
            <span>
              {fa(page * PAGE_SIZE + 1)} تا {fa(Math.min(filtered.length, (page + 1) * PAGE_SIZE))} از {fa(filtered.length)}
            </span>
            <div className="flex gap-1">
              <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
                قبلی
              </Button>
              <Button variant="outline" size="sm" disabled={page >= pages - 1} onClick={() => setPage((p) => p + 1)}>
                بعدی
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
