'use client';

import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportColumn } from '@/lib/list-export';

// The returns page is a server component: the export's columns (functions) live here.

export type ReturnExportRow = {
  createdAt: Date | string;
  orderNumber: number | null | undefined;
  customerName: string;
  productName: string;
  quantity: number;
  refundAmount: number;
  cashRefund: number;
  accountName: string;
  reason?: string | null;
};

export type ExchangeExportRow = {
  createdAt: Date | string;
  orderNumber: number | null | undefined;
  customerName: string;
  originalProductName: string;
  exchangeProductName: string;
  quantity: number;
  priceDifference: number;
  accountName: string;
};

const RETURN_COLUMNS: ExportColumn<ReturnExportRow>[] = [
  { header: 'تاریخ', value: (r) => r.createdAt, kind: 'date' },
  { header: 'سفارش', value: (r) => r.orderNumber, kind: 'number' },
  { header: 'مشتری', value: (r) => r.customerName },
  { header: 'کالا', value: (r) => r.productName },
  { header: 'تعداد', value: (r) => r.quantity, kind: 'number' },
  { header: 'ارزش کالا (تومان)', value: (r) => r.refundAmount, kind: 'money' },
  { header: 'وجه پس‌داده‌شده (تومان)', value: (r) => r.cashRefund, kind: 'money' },
  { header: 'حساب', value: (r) => r.accountName },
  { header: 'دلیل', value: (r) => r.reason },
];

const EXCHANGE_COLUMNS: ExportColumn<ExchangeExportRow>[] = [
  { header: 'تاریخ', value: (r) => r.createdAt, kind: 'date' },
  { header: 'سفارش', value: (r) => r.orderNumber, kind: 'number' },
  { header: 'مشتری', value: (r) => r.customerName },
  { header: 'از کالا', value: (r) => r.originalProductName },
  { header: 'به کالا', value: (r) => r.exchangeProductName },
  { header: 'تعداد', value: (r) => r.quantity, kind: 'number' },
  { header: 'مابه‌التفاوت (تومان)', value: (r) => r.priceDifference, kind: 'money' },
  { header: 'حساب', value: (r) => r.accountName },
];

export function ReturnsExport({ rows }: { rows: ReturnExportRow[] }) {
  return <ExportMenu title="عودت‌ها" columns={RETURN_COLUMNS} rows={rows} />;
}

export function ExchangesExport({ rows }: { rows: ExchangeExportRow[] }) {
  return <ExportMenu title="تعویض‌ها" columns={EXCHANGE_COLUMNS} rows={rows} />;
}
