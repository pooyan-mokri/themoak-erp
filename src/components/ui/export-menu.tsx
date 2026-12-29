'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { Download, FileSpreadsheet, FileText, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { exportListToExcel, printList, type ListExport } from '@/lib/list-export';

/**
 * «خروجی» for a list: Excel or PDF of the rows it is given (src/lib/list-export.ts).
 * Give it every row the list's filters and search leave, not only the page shown.
 * `rows` may be a function, so a large list is only turned into rows on export.
 */
export function ExportMenu<T>({
  rows,
  className,
  label = 'خروجی',
  ...list
}: Omit<ListExport<T>, 'rows'> & {
  rows: T[] | (() => T[]);
  className?: string;
  label?: string;
}) {
  const [busy, setBusy] = useState(false);
  const resolve = (): ListExport<T> => ({ ...list, rows: typeof rows === 'function' ? rows() : rows });
  const empty = typeof rows !== 'function' && rows.length === 0;

  const toExcel = async () => {
    setBusy(true);
    try {
      const resolved = resolve();
      await exportListToExcel(resolved);
      toast.success(`${resolved.rows.length.toLocaleString('fa-IR')} ردیف در فایل اکسل`);
    } catch (error) {
      console.error(error);
      toast.error('ساختن فایل اکسل نشد.');
    } finally {
      setBusy(false);
    }
  };

  const toPdf = () => {
    try {
      printList(resolve());
    } catch (error) {
      console.error(error);
      toast.error('آماده کردن PDF نشد.');
    }
  };

  return (
    <DropdownMenu dir="rtl">
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className={className} disabled={busy || empty} data-export-menu="">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
          {label}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={toExcel}>
          <FileSpreadsheet className="h-4 w-4" />
          اکسل (xlsx)
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={toPdf}>
          <FileText className="h-4 w-4" />
          PDF (چاپ / ذخیره)
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
