'use client';

import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportColumn } from '@/lib/list-export';
import type { ShareholderCapitalEvent } from '@/actions/shareholder';

const columns: ExportColumn<ShareholderCapitalEvent>[] = [
  { header: 'تاریخ', value: (e) => e.date, kind: 'date' },
  { header: 'نوع', value: (e) => (e.kind === 'deposit' ? 'واریز سرمایه' : 'برداشت سرمایه') },
  { header: 'سهامدار', value: (e) => e.shareholderName },
  { header: 'حساب', value: (e) => e.accountName },
  { header: 'مبلغ', value: (e) => e.amount, kind: 'number' },
  { header: 'ارز', value: (e) => (e.currency === 'TOMAN' ? 'تومان' : e.currency) },
  { header: 'مبلغ (تومان)', value: (e) => e.amountInToman, kind: 'money' },
  { header: 'توضیحات', value: (e) => e.description },
];

/** «خروجی» of the shareholders page's capital events. */
export function ShareholderEventsExport({ events }: { events: ShareholderCapitalEvent[] }) {
  return <ExportMenu title="رویدادهای سرمایه سهامداران" columns={columns} rows={events} />;
}
