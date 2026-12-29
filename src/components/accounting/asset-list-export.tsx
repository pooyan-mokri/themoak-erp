'use client';

import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportColumn } from '@/lib/list-export';

/** One fixed asset as the assets page lists it; plain values, so a server page can pass it. */
export type AssetExportRow = {
  name: string;
  purchaseDate: Date | string;
  purchasePrice: number;
  currentValue: number;
  usefulLife: number | null;
};

const columns: ExportColumn<AssetExportRow>[] = [
  { header: 'نام دارایی', value: (a) => a.name },
  { header: 'تاریخ خرید', value: (a) => a.purchaseDate, kind: 'date' },
  { header: 'قیمت خرید (تومان)', value: (a) => a.purchasePrice, kind: 'money' },
  { header: 'ارزش فعلی تخمینی (تومان)', value: (a) => Math.round(a.currentValue), kind: 'money' },
  { header: 'عمر مفید (سال)', value: (a) => a.usefulLife, kind: 'number' },
];

/** «خروجی» of the fixed-assets list. */
export function AssetListExport({ rows }: { rows: AssetExportRow[] }) {
  return <ExportMenu title="دارایی‌های ثابت" columns={columns} rows={rows} />;
}
