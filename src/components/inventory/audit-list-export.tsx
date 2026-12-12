'use client';

import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportColumn } from '@/lib/list-export';

/** One stock count as the audits page lists it, in plain values the server page can send. */
export type AuditExportRow = {
  auditNumber: string;
  status: string;
  warehouseName: string;
  items: number;
  teams: number;
  createdAt: string;
  description: string | null;
};

const STATUS_LABELS: Record<string, string> = {
  PLANNED: 'برنامه‌ریزی شده',
  IN_PROGRESS: 'در حال انجام',
  COMPLETED: 'تکمیل شده',
  CANCELLED: 'لغو شده',
};

const columns: ExportColumn<AuditExportRow>[] = [
  { header: 'شماره', value: (a) => a.auditNumber },
  { header: 'وضعیت', value: (a) => STATUS_LABELS[a.status] ?? a.status },
  { header: 'انبار', value: (a) => a.warehouseName },
  { header: 'آیتم‌ها', value: (a) => a.items, kind: 'number' },
  { header: 'تیم', value: (a) => a.teams, kind: 'number' },
  { header: 'تاریخ ایجاد', value: (a) => a.createdAt, kind: 'date' },
  { header: 'توضیحات', value: (a) => a.description },
];

export function AuditListExport({ rows }: { rows: AuditExportRow[] }) {
  return <ExportMenu title="انبارگردانی" columns={columns} rows={rows} />;
}
