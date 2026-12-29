'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { RefreshCw, Send } from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { SectionCard } from '@/components/dashboard/section-card';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportColumn } from '@/lib/list-export';
import { formatJalaliDate } from '@/lib/date-utils';
import { moadianStatusLabel } from '@/lib/moadian/settings';
import { cancelMoadianInvoice, refreshMoadianStatus, sendMoadianInvoices } from '@/actions/moadian';
import type { MoadianInvoiceRow, MoadianOrderRow, MoadianOverview } from '@/actions/moadian';

/** Amounts on this page are Rial: what the invoice says. */
const rial = (n: number) => Math.round(n).toLocaleString('fa-IR');

const TONES: Record<string, string> = {
  SUCCESS: 'bg-success-soft text-success',
  FAILED: 'bg-danger-soft text-danger',
  SEND_ERROR: 'bg-danger-soft text-danger',
  NOT_FOUND: 'bg-danger-soft text-danger',
  IN_PROGRESS: 'bg-brand-soft text-brand',
  PENDING: 'bg-secondary text-foreground',
};

function StatusChip({ invoice }: { invoice: MoadianInvoiceRow }) {
  return (
    <span className={`inline-block rounded px-1.5 py-0.5 text-[11.5px] ${TONES[invoice.status] ?? 'bg-secondary'}`}>
      {invoice.kind === 'CANCEL' ? 'ابطال: ' : ''}
      {moadianStatusLabel(invoice.status)}
    </span>
  );
}

function Messages({ invoice }: { invoice: MoadianInvoiceRow | null }) {
  if (!invoice) return null;
  const list = [...invoice.errors.map((e) => ({ ...e, error: true })), ...invoice.warnings.map((e) => ({ ...e, error: false }))];
  if (!list.length) return null;
  return (
    <ul className="mt-1 space-y-0.5 text-[11.5px]">
      {list.map((item, i) => (
        <li key={i} className={item.error ? 'text-danger' : 'text-warning'}>
          {item.code ? <span dir="ltr">{item.code}: </span> : null}
          {item.message}
        </li>
      ))}
    </ul>
  );
}

export function MoadianPage({ overview, canSend }: { overview: MoadianOverview; canSend: boolean }) {
  const router = useRouter();
  const { settings, orders } = overview;
  const sendable = useMemo(() => orders.filter((o) => o.canSend), [orders]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [report, setReport] = useState<{ success: boolean; message: string } | null>(null);
  const blocked = overview.ready ?? (!overview.hasCertificate ? 'گواهی امضا در تنظیمات مودیان وارد نشده است.' : null);

  const act = async (name: string, action: () => Promise<{ success: boolean; message: string }>) => {
    setBusy(name);
    try {
      const result = await action();
      setReport(result);
      if (result.success) toast.success(result.message.split('\n')[0]);
      else toast.error(result.message.split('\n')[0]);
      setSelected(new Set());
      router.refresh();
    } finally {
      setBusy(null);
    }
  };

  const toggle = (order: MoadianOrderRow, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(order.orderId);
      else next.delete(order.orderId);
      return next;
    });

  const inProgress = orders.filter((o) => o.original?.status === 'IN_PROGRESS' || o.cancellation?.status === 'IN_PROGRESS').length;
  const accepted = orders.filter((o) => o.original?.status === 'SUCCESS' && o.cancellation?.status !== 'SUCCESS').length;
  const attention = orders.filter((o) => o.outdated || o.problem || ['FAILED', 'SEND_ERROR', 'NOT_FOUND'].includes(o.original?.status ?? '')).length;

  const amountOf = (o: MoadianOrderRow) => o.current ?? (o.original ? { total: o.original.total, vat: o.original.vat } : null);
  const statusText = (invoice: MoadianInvoiceRow) => `${invoice.kind === 'CANCEL' ? 'ابطال: ' : ''}${moadianStatusLabel(invoice.status)}`;
  const exportColumns: ExportColumn<MoadianOrderRow>[] = [
    { header: 'سفارش', value: (o) => o.orderNumber, kind: 'number' },
    { header: 'مشتری', value: (o) => o.customerName },
    { header: 'تاریخ', value: (o) => o.date, kind: 'date' },
    { header: 'مبلغ صورتحساب (ریال)', value: (o) => amountOf(o)?.total, kind: 'money' },
    { header: 'مالیات (ریال)', value: (o) => amountOf(o)?.vat, kind: 'money' },
    {
      header: 'وضعیت',
      value: (o) =>
        [o.original ? statusText(o.original) : 'ارسال نشده', o.cancellation ? statusText(o.cancellation) : '', o.orderStatus === 'CANCELLED' ? 'سفارش لغو شده' : '']
          .filter(Boolean)
          .join(' — '),
    },
    { header: 'شماره مالیاتی', value: (o) => o.original?.taxId },
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        title="صورتحساب‌های مودیان"
        description={`فروش‌های اسنپ‌پی در سامانهٔ مودیان — محیط ${settings.environment === 'PRODUCTION' ? 'عملیاتی' : 'آزمایشی'}؛ مبالغ به ریال`}
        actions={
          <Button asChild variant="outline">
            <Link href="/dashboard/settings/moadian">تنظیمات مودیان</Link>
          </Button>
        }
      />

      {blocked && <p className="rounded-md bg-warning-soft px-3 py-2.5 text-[12.5px] text-warning">{blocked}</p>}

      <div className="grid gap-3 sm:grid-cols-4">
        {[
          ['آمادهٔ ارسال', sendable.length],
          ['در حال بررسی', inProgress],
          ['تأییدشده', accepted],
          ['نیاز به رسیدگی', attention],
        ].map(([label, value]) => (
          <div key={label} className="rounded-lg border bg-card p-4">
            <p className="text-[12px] text-muted-foreground">{label}</p>
            <p className="mt-1 text-[19px] font-medium tabular-nums">{rial(Number(value))}</p>
          </div>
        ))}
      </div>

      {canSend && (
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={busy !== null || !!blocked || selected.size === 0}
            onClick={() => act('send', () => sendMoadianInvoices([...selected]))}
          >
            <Send className="me-1.5 size-4" />
            {busy === 'send' ? 'در حال ارسال...' : `ارسال ${rial(selected.size)} صورتحساب`}
          </Button>
          <Button
            variant="outline"
            disabled={busy !== null || !!blocked || sendable.length === 0}
            onClick={() => setSelected(new Set(sendable.map((o) => o.orderId)))}
          >
            انتخاب همهٔ آماده‌ها
          </Button>
          <Button variant="outline" disabled={busy !== null || inProgress === 0} onClick={() => act('refresh', () => refreshMoadianStatus())}>
            <RefreshCw className="me-1.5 size-4" />
            {busy === 'refresh' ? 'در حال بررسی...' : 'بررسی وضعیت'}
          </Button>
        </div>
      )}

      {report && (
        <p
          className={`whitespace-pre-line rounded-md px-3 py-2.5 text-[12.5px] ${report.success ? 'bg-success-soft text-success' : 'bg-danger-soft text-danger'}`}
        >
          {report.message}
        </p>
      )}

      <SectionCard
        title="فروش‌های اسنپ‌پی"
        count={rial(orders.length)}
        aside={<ExportMenu title="صورتحساب‌های مودیان" subtitle="مبالغ به ریال" columns={exportColumns} rows={orders} />}
      >
        {orders.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-muted-foreground">هنوز فروشی با اسنپ‌پی ثبت نشده است.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead className="text-muted-foreground">
                <tr className="border-b">
                  {canSend && <th className="w-8 px-3 py-1.5" />}
                  <th className="px-3 py-1.5 text-start font-normal">سفارش</th>
                  <th className="px-3 py-1.5 text-start font-normal">تاریخ</th>
                  <th className="px-3 py-1.5 text-start font-normal">مبلغ صورتحساب (ریال)</th>
                  <th className="px-3 py-1.5 text-start font-normal">مالیات (ریال)</th>
                  <th className="px-3 py-1.5 text-start font-normal">وضعیت</th>
                  <th className="px-3 py-1.5 text-start font-normal">شماره مالیاتی</th>
                  {canSend && <th className="px-3 py-1.5" />}
                </tr>
              </thead>
              <tbody>
                {orders.map((order) => {
                  const shown = order.original;
                  const amount = order.current ?? (shown ? { total: shown.total, vat: shown.vat } : null);
                  return (
                    <tr key={order.orderId} className="border-b align-top last:border-0">
                      {canSend && (
                        <td className="px-3 py-2">
                          <Checkbox
                            checked={selected.has(order.orderId)}
                            disabled={!order.canSend || !!blocked}
                            onCheckedChange={(on) => toggle(order, on === true)}
                            aria-label={`انتخاب سفارش ${order.orderNumber}`}
                          />
                        </td>
                      )}
                      <td className="px-3 py-2">
                        <Link className="text-brand hover:underline" href={`/dashboard/sales/history/${order.orderId}`}>
                          #{rial(order.orderNumber)}
                        </Link>
                        {order.customerName && <div className="text-[11.5px] text-muted-foreground">{order.customerName}</div>}
                        {order.orderStatus === 'CANCELLED' && <div className="text-[11.5px] text-danger">لغو شده</div>}
                      </td>
                      <td className="px-3 py-2 tabular-nums">{formatJalaliDate(order.date)}</td>
                      <td className="px-3 py-2 tabular-nums">{amount ? rial(amount.total) : '—'}</td>
                      <td className="px-3 py-2 tabular-nums">{amount ? rial(amount.vat) : '—'}</td>
                      <td className="px-3 py-2">
                        <div className="flex flex-wrap gap-1">
                          {shown ? <StatusChip invoice={shown} /> : <span className="text-muted-foreground">ارسال نشده</span>}
                          {order.cancellation && <StatusChip invoice={order.cancellation} />}
                        </div>
                        {order.problem && !shown && <p className="mt-1 text-[11.5px] text-danger">{order.problem}</p>}
                        {order.outdated && (
                          <p className="mt-1 text-[11.5px] text-warning">
                            سفارش پس از ارسال تغییر کرده (مرجوعی یا لغو)؛ صورتحساب را ابطال و دوباره ارسال کنید.
                          </p>
                        )}
                        <Messages invoice={order.cancellation?.status === 'SUCCESS' ? null : order.cancellation} />
                        <Messages invoice={shown} />
                      </td>
                      <td className="px-3 py-2">
                        {shown ? (
                          <span dir="ltr" className="font-mono text-[11px]">
                            {shown.taxId}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      {canSend && (
                        <td className="px-3 py-2 text-end">
                          {order.canCancel && shown && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busy !== null || !!blocked}
                              onClick={() => {
                                if (!window.confirm(`صورتحساب سفارش ${rial(order.orderNumber)} در سامانهٔ مودیان ابطال شود؟`)) return;
                                act(`cancel-${shown.id}`, () => cancelMoadianInvoice(shown.id));
                              }}
                            >
                              ابطال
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
        )}
      </SectionCard>
    </div>
  );
}
