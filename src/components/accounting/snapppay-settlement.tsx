'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Download, Undo2 } from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { SectionCard } from '@/components/dashboard/section-card';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { accountLabel } from '@/lib/account-label';
import { JalaliDatePicker } from '@/components/ui/jalali-date-picker';
import { ReceiptUpload } from '@/components/accounting/receipt-upload';
import { useRequestId } from '@/components/ui/request-id';
import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportColumn } from '@/lib/list-export';
import { formatJalaliDate } from '@/lib/date-utils';
import { applySnappPayRates, recordSnappPaySettlement, undoSnappPaySettlement } from '@/actions/snapppay';
import type {
  SnappPayOverview as Overview,
  SnappPayPendingSale,
  SnappPaySettlementRow,
  SnappPayVatReport as VatReport,
} from '@/actions/snapppay';

const fa = (n: number) => Math.round(n).toLocaleString('fa-IR');
const percentFa = (n: number) => n.toLocaleString('fa-IR', { maximumFractionDigits: 2 });
const dayKey = (date: Date | string) => new Date(date).toISOString().slice(0, 10);

const pendingColumns: ExportColumn<SnappPayPendingSale>[] = [
  { header: 'تاریخ واریز', value: (sale) => sale.expectedPayoutDate, kind: 'date' },
  { header: 'سفارش', value: (sale) => sale.orderNumber, kind: 'number' },
  { header: 'تاریخ فروش', value: (sale) => sale.saleDate, kind: 'date' },
  { header: 'مشتری', value: (sale) => sale.customerName },
  { header: 'کد پیگیری', value: (sale) => sale.trackingCode },
  { header: 'مبلغ فاکتور (تومان)', value: (sale) => sale.charged, kind: 'money' },
  { header: 'کمیسیون و مالیات آن (تومان)', value: (sale) => sale.commission + sale.commissionVat, kind: 'money' },
  { header: 'خالص (تومان)', value: (sale) => sale.net, kind: 'money' },
];

const settlementColumns: ExportColumn<SnappPaySettlementRow>[] = [
  { header: 'تاریخ', value: (row) => row.date, kind: 'date' },
  { header: 'حساب', value: (row) => row.accountName },
  { header: 'فروش‌ها', value: (row) => row.salesCount, kind: 'number' },
  { header: 'مورد انتظار (تومان)', value: (row) => row.expectedAmount, kind: 'money' },
  { header: 'واریزشده (تومان)', value: (row) => row.receivedAmount, kind: 'money' },
  {
    header: 'مغایرت (تومان)',
    value: (row) => (Math.abs(row.receivedAmount - row.expectedAmount) > 0.5 ? row.receivedAmount - row.expectedAmount : 0),
    kind: 'money',
  },
  { header: 'توضیح', value: (row) => row.note },
];

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border bg-card p-4">
      <p className="text-[12px] text-muted-foreground">{label}</p>
      <p className="mt-1 text-[19px] font-medium tabular-nums">{value}</p>
      {hint && <p className="mt-0.5 text-[11.5px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

export function SnappPaySettlementPage({
  overview,
  vat,
  canRecord,
  isAdmin,
}: {
  overview: Overview;
  vat: VatReport;
  canRecord: boolean;
  isAdmin: boolean;
}) {
  const router = useRouter();
  const { pending, adjustments, settlements, settings, accounts } = overview;
  const now = Date.now();

  // Each expected deposit day with its sales, oldest first.
  const groups = useMemo(() => {
    const byDay = new Map<string, typeof pending>();
    for (const sale of pending) {
      const key = dayKey(sale.expectedPayoutDate);
      byDay.set(key, [...(byDay.get(key) ?? []), sale]);
    }
    return Array.from(byDay.entries()).map(([key, sales]) => ({
      key,
      date: sales[0].expectedPayoutDate,
      sales,
      net: sales.reduce((sum, sale) => sum + sale.net, 0),
      charged: sales.reduce((sum, sale) => sum + sale.charged, 0),
    }));
  }, [pending]);

  // Due deposits are ticked to start with: the sales whose day has come.
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(pending.filter((sale) => new Date(sale.expectedPayoutDate).getTime() <= now).map((sale) => sale.saleId)),
  );
  const adjustmentTotal = adjustments.reduce((sum, row) => sum + row.change, 0);
  const selectedNet = pending.filter((sale) => selected.has(sale.saleId)).reduce((sum, sale) => sum + sale.net, 0);
  const expected = selectedNet + adjustmentTotal;

  const [received, setReceived] = useState<string>('');
  const [accountId, setAccountId] = useState<string>(settings.settlementAccountId ?? accounts[0]?.id ?? '');
  const [date, setDate] = useState<Date>(new Date());
  const [receiptUrl, setReceiptUrl] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [applying, setApplying] = useState(false);
  const [requestId, renewRequestId] = useRequestId();

  const receivedValue = received === '' ? expected : Number(received);
  const difference = receivedValue - expected;

  const toggle = (ids: string[], on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });

  const submit = async () => {
    if (!accountId) {
      toast.error('حساب بانکی واریز را انتخاب کنید.');
      return;
    }
    if (!(receivedValue >= 0)) {
      toast.error('مبلغ واریزی نامعتبر است.');
      return;
    }
    setSubmitting(true);
    const result = await recordSnappPaySettlement({
      saleIds: Array.from(selected),
      accountId,
      receivedAmount: receivedValue,
      expectedAmount: expected,
      date: date.toISOString(),
      receiptUrl: receiptUrl || undefined,
      note,
      requestId,
    });
    setSubmitting(false);
    if (result.success) {
      toast.success(result.message);
      renewRequestId();
      setReceived('');
      setReceiptUrl('');
      setNote('');
      setSelected(new Set());
      router.refresh();
    } else {
      toast.error(result.message);
    }
  };

  const undo = async (id: string) => {
    if (!window.confirm('این تسویه برگردانده شود؟ واریز آن از حساب بانک برداشته می‌شود و فروش‌هایش دوباره در انتظار تسویه می‌شوند.')) return;
    const result = await undoSnappPaySettlement(id);
    if (result.success) {
      toast.success(result.message);
      router.refresh();
    } else {
      toast.error(result.message);
    }
  };

  const nextDue = groups[0];

  // Sales booked at other commission rates than the settings' now.
  const stale = pending.filter((sale) => sale.netAtSettings !== null);
  const staleNet = stale.reduce((sum, sale) => sum + sale.net, 0);
  const staleNetAfter = stale.reduce((sum, sale) => sum + (sale.netAtSettings ?? 0), 0);
  const applyRates = async () => {
    setApplying(true);
    const result = await applySnappPayRates();
    setApplying(false);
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
        title="تسویه اسنپ‌پی"
        description={`فروش‌های اقساطی اسنپ‌پی؛ واریز ماهانه روز ${fa(settings.settlementDay)} ماه بعد، کمیسیون ${percentFa(settings.commissionRate)}٪ + مالیات آن`}
        actions={
          <Button asChild variant="outline">
            <Link href="/dashboard/settings/snapppay">تنظیمات اسنپ‌پی</Link>
          </Button>
        }
      />

      {!settings.enabled && (
        <p className="rounded-md bg-warning-soft px-3 py-2.5 text-[12.5px] text-warning">
          پرداخت با اسنپ‌پی در تنظیمات غیرفعال است و در صندوق فروش دیده نمی‌شود.
        </p>
      )}

      {stale.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-warning-soft px-3 py-2.5 text-[12.5px] text-warning">
          <p>
            {fa(stale.length)} فروش تسویه‌نشده با نرخ دیگری از کمیسیون ثبت شده است. با نرخ تنظیمات ({percentFa(settings.commissionRate)}٪ + مالیات{' '}
            {percentFa(settings.commissionVatRate)}٪ آن) خالص این فروش‌ها از {fa(staleNet)} به {fa(staleNetAfter)} تومان تغییر می‌کند.
          </p>
          {canRecord && (
            <Button type="button" size="sm" variant="outline" onClick={applyRates} disabled={applying}>
              {applying ? 'در حال محاسبه...' : 'محاسبهٔ دوباره با نرخ تنظیمات'}
            </Button>
          )}
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="طلب از اسنپ‌پی" value={`${fa(overview.balance)} تومان`} hint="مانده حساب اسنپ‌پی" />
        <Stat label="فروش‌های تسویه‌نشده" value={fa(pending.length)} hint={`${fa(pending.reduce((s, x) => s + x.net, 0))} تومان خالص`} />
        <Stat
          label="واریز بعدی"
          value={nextDue ? formatJalaliDate(nextDue.date) : '—'}
          hint={nextDue ? `${fa(nextDue.net)} تومان` : 'چیزی در انتظار نیست'}
        />
      </div>

      <SectionCard
        title="در انتظار واریز"
        count={fa(pending.length)}
        aside={<ExportMenu title="فروش‌های اسنپ‌پی در انتظار واریز" columns={pendingColumns} rows={pending} />}
      >
        {groups.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-muted-foreground">همهٔ فروش‌های اسنپ‌پی تسویه شده‌اند.</p>
        ) : (
          <div className="space-y-4">
            {groups.map((group) => {
              const ids = group.sales.map((sale) => sale.saleId);
              const all = ids.every((id) => selected.has(id));
              const due = new Date(group.date).getTime() <= now;
              return (
                <div key={group.key} className="overflow-hidden rounded-md border">
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-secondary px-3 py-2 text-[13px]">
                    <label className="flex cursor-pointer items-center gap-2 font-medium">
                      {canRecord && <Checkbox checked={all} onCheckedChange={(on) => toggle(ids, on === true)} />}
                      واریز {formatJalaliDate(group.date)}
                      {due && <span className="rounded bg-warning-soft px-1.5 text-[11px] font-normal text-warning">سررسید شده</span>}
                    </label>
                    <span className="tabular-nums text-muted-foreground">
                      {fa(group.sales.length)} فروش · خالص <span className="font-medium text-foreground">{fa(group.net)}</span> تومان
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-[12.5px]">
                      <thead className="text-muted-foreground">
                        <tr className="border-b">
                          {canRecord && <th className="w-8 px-3 py-1.5" />}
                          <th className="px-3 py-1.5 text-start font-normal">سفارش</th>
                          <th className="px-3 py-1.5 text-start font-normal">تاریخ فروش</th>
                          <th className="px-3 py-1.5 text-start font-normal">مشتری</th>
                          <th className="px-3 py-1.5 text-start font-normal">کد پیگیری</th>
                          <th className="px-3 py-1.5 text-end font-normal">مبلغ فاکتور</th>
                          <th className="px-3 py-1.5 text-end font-normal">کمیسیون و مالیات آن</th>
                          <th className="px-3 py-1.5 text-end font-normal">خالص</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.sales.map((sale) => (
                          <tr key={sale.saleId} className="border-b last:border-0">
                            {canRecord && (
                              <td className="px-3 py-1.5">
                                <Checkbox checked={selected.has(sale.saleId)} onCheckedChange={(on) => toggle([sale.saleId], on === true)} />
                              </td>
                            )}
                            <td className="px-3 py-1.5">
                              <Link href={`/dashboard/sales/history/${sale.orderId}`} className="text-brand hover:underline">
                                #{fa(sale.orderNumber)}
                              </Link>
                            </td>
                            <td className="px-3 py-1.5">{formatJalaliDate(sale.saleDate)}</td>
                            <td className="px-3 py-1.5">{sale.customerName ?? '—'}</td>
                            <td className="px-3 py-1.5 font-mono" dir="ltr">{sale.trackingCode ?? '—'}</td>
                            <td className="px-3 py-1.5 text-end tabular-nums">{fa(sale.charged)}</td>
                            <td className="px-3 py-1.5 text-end tabular-nums">− {fa(sale.commission + sale.commissionVat)}</td>
                            <td className="px-3 py-1.5 text-end font-medium tabular-nums">{fa(sale.net)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>

      {adjustments.length > 0 && (
        <SectionCard title="مرجوعی و لغو فروش‌های تسویه‌شده" count={fa(adjustments.length)}>
          <p className="-mt-1.5 mb-2 text-xs text-muted-foreground">
            این مبالغ از واریز بعدی اسنپ‌پی کم می‌شوند و خودکار در تسویهٔ بعدی حساب می‌شوند.
          </p>
          <ul className="divide-y text-[12.5px]">
            {adjustments.map((row) => (
              <li key={row.saleId} className="flex justify-between py-1.5">
                <Link href={`/dashboard/sales/history/${row.orderId}`} className="text-brand hover:underline">
                  سفارش #{fa(row.orderNumber)} {row.customerName ? `— ${row.customerName}` : ''}
                </Link>
                <span className="tabular-nums">{row.change < 0 ? `− ${fa(-row.change)}` : fa(row.change)}</span>
              </li>
            ))}
          </ul>
        </SectionCard>
      )}

      {canRecord && (pending.length > 0 || adjustments.length > 0) && (
        <SectionCard title="ثبت واریز اسنپ‌پی">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>حساب بانکی واریز</Label>
              <Select value={accountId} onValueChange={setAccountId}>
                <SelectTrigger>
                  <SelectValue placeholder="انتخاب حساب" />
                </SelectTrigger>
                <SelectContent>
                  {accounts.map((account) => (
                    <SelectItem key={account.id} value={account.id}>
                      {accountLabel(account)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <JalaliDatePicker name="settlementDate" label="تاریخ واریز" defaultValue={date} onChange={(d) => d && setDate(d)} required />
            <div className="space-y-1.5">
              <Label htmlFor="snapp-received">مبلغ واریزشده (تومان)</Label>
              <Input
                id="snapp-received"
                type="number"
                min="0"
                dir="ltr"
                placeholder={String(Math.round(expected))}
                value={received}
                onChange={(event) => setReceived(event.target.value)}
              />
              <p className="text-[11.5px] text-muted-foreground">مبلغ دقیق صورت‌حساب بانک؛ خالی یعنی برابر مبلغ مورد انتظار.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="snapp-note">توضیح (اختیاری)</Label>
              <Input id="snapp-note" value={note} onChange={(event) => setNote(event.target.value)} />
            </div>
          </div>
          <div className="mt-3">
            <ReceiptUpload currentUrl={receiptUrl} onUploadComplete={setReceiptUrl} onRemove={() => setReceiptUrl('')} />
          </div>
          <dl className="mt-3 space-y-1.5 border-t pt-3 text-[13px]">
            <div className="flex justify-between">
              <dt className="text-muted-foreground">خالص فروش‌های انتخاب‌شده ({fa(selected.size)})</dt>
              <dd className="tabular-nums">{fa(selectedNet)}</dd>
            </div>
            {adjustments.length > 0 && (
              <div className="flex justify-between">
                <dt className="text-muted-foreground">مرجوعی‌های تسویه‌شده‌های قبلی</dt>
                <dd className="tabular-nums">{adjustmentTotal < 0 ? `− ${fa(-adjustmentTotal)}` : fa(adjustmentTotal)}</dd>
              </div>
            )}
            <div className="flex justify-between font-medium">
              <dt>مبلغ مورد انتظار</dt>
              <dd className="tabular-nums">{fa(expected)} تومان</dd>
            </div>
            {Math.abs(difference) > 0.5 && (
              <div className="flex justify-between rounded-md bg-warning-soft px-3 py-2 text-warning">
                <dt>مغایرت ({difference < 0 ? 'کسری' : 'اضافه'}) — به‌عنوان «مغایرت تسویه اسنپ‌پی» ثبت می‌شود</dt>
                <dd className="tabular-nums">{fa(Math.abs(difference))}</dd>
              </div>
            )}
          </dl>
          <div className="mt-3 flex justify-end">
            <Button onClick={submit} disabled={submitting || (selected.size === 0 && adjustments.length === 0)}>
              {submitting ? 'در حال ثبت...' : 'ثبت واریز'}
            </Button>
          </div>
        </SectionCard>
      )}

      <SectionCard
        title="واریزهای ثبت‌شده"
        count={fa(settlements.length)}
        aside={<ExportMenu title="واریزهای اسنپ‌پی" columns={settlementColumns} rows={settlements} />}
      >
        {settlements.length === 0 ? (
          <p className="py-4 text-center text-[13px] text-muted-foreground">هنوز واریزی ثبت نشده است.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead className="text-muted-foreground">
                <tr className="border-b">
                  <th className="px-3 py-1.5 text-start font-normal">تاریخ</th>
                  <th className="px-3 py-1.5 text-start font-normal">حساب</th>
                  <th className="px-3 py-1.5 text-end font-normal">فروش‌ها</th>
                  <th className="px-3 py-1.5 text-end font-normal">مورد انتظار</th>
                  <th className="px-3 py-1.5 text-end font-normal">واریزشده</th>
                  <th className="px-3 py-1.5 text-end font-normal">مغایرت</th>
                  {isAdmin && <th className="w-10 px-3 py-1.5" />}
                </tr>
              </thead>
              <tbody>
                {settlements.map((row, index) => (
                  <tr key={row.id} className="border-b last:border-0">
                    <td className="px-3 py-1.5">{formatJalaliDate(row.date)}</td>
                    <td className="px-3 py-1.5">{row.accountName}</td>
                    <td className="px-3 py-1.5 text-end tabular-nums">{fa(row.salesCount)}</td>
                    <td className="px-3 py-1.5 text-end tabular-nums">{fa(row.expectedAmount)}</td>
                    <td className="px-3 py-1.5 text-end tabular-nums">{fa(row.receivedAmount)}</td>
                    <td className="px-3 py-1.5 text-end tabular-nums">
                      {Math.abs(row.receivedAmount - row.expectedAmount) > 0.5 ? fa(row.receivedAmount - row.expectedAmount) : '—'}
                    </td>
                    {isAdmin && (
                      <td className="px-3 py-1.5">
                        {index === 0 && (
                          <Button variant="ghost" size="icon" onClick={() => undo(row.id)} aria-label="برگرداندن این تسویه">
                            <Undo2 className="h-4 w-4" />
                          </Button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>

      <VatSection vat={vat} />
    </div>
  );
}

/** The month's Snapp Pay invoices and their VAT, to enter in سامانه مودیان. */
function VatSection({ vat }: { vat: VatReport }) {
  const router = useRouter();
  const download = () => {
    const header = ['شماره سفارش', 'تاریخ', 'مشتری', 'موبایل', 'شناسه ملی/اقتصادی', 'کد پیگیری اسنپ‌پی', 'مبلغ بدون مالیات', 'نرخ مالیات', 'مالیات بر ارزش افزوده', 'مبلغ فاکتور', 'کمیسیون اسنپ‌پی', 'مالیات کمیسیون'];
    const lines = vat.rows.map((row) => [
      row.orderNumber,
      formatJalaliDate(row.date),
      row.customerName ?? '',
      row.customerPhone ?? '',
      row.customerTaxId ?? '',
      row.trackingCode ?? '',
      row.base,
      row.vatRate,
      row.vat,
      row.charged,
      row.commission,
      row.commissionVat,
    ]);
    const csv = [header, ...lines]
      .map((line) => line.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(','))
      .join('\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `snapppay-vat-${vat.month.replace('/', '-')}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <SectionCard
      title="مالیات بر ارزش افزوده — سامانهٔ مودیان"
      aside={
        <div className="flex items-center gap-2">
          <Select value={vat.month} onValueChange={(month) => router.push(`/dashboard/accounting/snapppay?month=${encodeURIComponent(month)}`)}>
            <SelectTrigger className="h-8 w-28">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(vat.months.length ? vat.months : [vat.month]).map((month) => (
                <SelectItem key={month} value={month}>
                  {month}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button variant="outline" size="sm" onClick={download} disabled={vat.rows.length === 0}>
            <Download className="h-4 w-4" />
            CSV
          </Button>
        </div>
      }
    >
      <p className="-mt-1.5 mb-3 text-xs leading-relaxed text-muted-foreground">
        فاکتورهای فروش اسنپ‌پی این ماه با مالیات هر کدام، برای ثبت در سامانهٔ مودیان. مالیات کمیسیون اسنپ‌پی اعتبار مالیاتی است و از
        مالیات فروش کم می‌شود.
      </p>
      <div className="grid gap-3 sm:grid-cols-4">
        <Stat label="فروش بدون مالیات" value={fa(vat.totals.base)} />
        <Stat label="مالیات فروش" value={fa(vat.totals.vat)} />
        <Stat label="مالیات کمیسیون (اعتبار)" value={fa(vat.totals.commissionVat)} />
        <Stat label="مالیات قابل پرداخت" value={fa(vat.totals.vatDue)} />
      </div>
      {vat.rows.length > 0 && (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-[12.5px]">
            <thead className="text-muted-foreground">
              <tr className="border-b">
                <th className="px-3 py-1.5 text-start font-normal">سفارش</th>
                <th className="px-3 py-1.5 text-start font-normal">تاریخ</th>
                <th className="px-3 py-1.5 text-start font-normal">مشتری</th>
                <th className="px-3 py-1.5 text-end font-normal">بدون مالیات</th>
                <th className="px-3 py-1.5 text-end font-normal">+ مالیات بر ارزش افزوده</th>
                <th className="px-3 py-1.5 text-end font-normal">مبلغ فاکتور</th>
              </tr>
            </thead>
            <tbody>
              {vat.rows.map((row) => (
                <tr key={row.orderId} className="border-b last:border-0">
                  <td className="px-3 py-1.5">#{fa(row.orderNumber)}</td>
                  <td className="px-3 py-1.5">{formatJalaliDate(row.date)}</td>
                  <td className="px-3 py-1.5">{row.customerName ?? '—'}</td>
                  <td className="px-3 py-1.5 text-end tabular-nums">{fa(row.base)}</td>
                  <td className="px-3 py-1.5 text-end tabular-nums">{fa(row.vat)}</td>
                  <td className="px-3 py-1.5 text-end tabular-nums">{fa(row.charged)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </SectionCard>
  );
}
