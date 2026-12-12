/**
 * Excel and PDF export for any list: the rows a list shows (after its filters
 * and search, every page of them) and the columns it names.
 *
 * Excel keeps numbers as numbers, so they add up in the sheet; dates become
 * Jalali text. PDF goes through the browser's own print dialog («Save as
 * PDF»), as the journal's does: JS PDF libraries do not shape Persian, the
 * browser does, and the text stays selectable.
 */

import { formatJalaliDate } from '@/lib/date-utils';
import { toLatinDigits } from '@/lib/digits';

export type ExportCell = string | number | boolean | Date | null | undefined;

export interface ExportColumn<T> {
  header: string;
  value: (row: T, index: number) => ExportCell;
  /** `money` and `number` print with separators and align as figures; `date` as a Jalali date. */
  kind?: 'text' | 'number' | 'money' | 'date';
}

export interface ListExport<T> {
  /** The sheet's and the printout's title, e.g. «مشتریان». */
  title: string;
  columns: ExportColumn<T>[];
  rows: T[];
  /** A line under the title in the printout, e.g. the filter in force. */
  subtitle?: string;
  /** The file's name without extension; the title and today's date by default. */
  fileName?: string;
  /** Landscape for wide lists; by default when there are more than 6 columns. */
  landscape?: boolean;
}

const today = () => toLatinDigits(formatJalaliDate(new Date())).replace(/\//g, '-');

export function exportFileName(list: Pick<ListExport<unknown>, 'title' | 'fileName'>): string {
  const base = list.fileName || `${list.title}-${today()}`;
  // Browsers turn a zero-width non-joiner in a file name into «_»: drop it (فرصت‌های → فرصتهای).
  return base.replace(/\u200c/g, '').replace(/[\\/:*?"<>|\s]+/g, '-');
}

function isDate(value: ExportCell): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

/** A date as Jalali text, 1405/09/21: Latin digits, so a sheet sorts and filters it. */
const jalali = (date: Date) => toLatinDigits(formatJalaliDate(date));

/** One cell as Excel takes it: numbers stay numbers, dates become Jalali text. */
export function excelCell(value: ExportCell, kind: ExportColumn<unknown>['kind']): string | number {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'boolean') return value ? 'بله' : 'خیر';
  if (isDate(value)) return jalali(value);
  if (kind === 'date' && typeof value === 'string') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : jalali(date);
  }
  if ((kind === 'money' || kind === 'number') && typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
    return Number(value);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : '';
  return String(value);
}

/** One cell as the printout shows it. */
export function printCell(value: ExportCell, kind: ExportColumn<unknown>['kind']): string {
  const cell = excelCell(value, kind);
  if (cell === '') return '-';
  if (typeof cell === 'number') {
    return kind === 'money' ? Math.round(cell).toLocaleString('fa-IR') : cell.toLocaleString('fa-IR');
  }
  return kind === 'date' || isDate(value) ? formatJalaliDate(new Date(value as Date | string)) : cell;
}

/** The sheet as rows of cells: the header row first. */
export function excelRows<T>(list: ListExport<T>): (string | number)[][] {
  return [
    list.columns.map((c) => c.header),
    ...list.rows.map((row, i) => list.columns.map((c) => excelCell(c.value(row, i), c.kind))),
  ];
}

export async function exportListToExcel<T>(list: ListExport<T>): Promise<void> {
  const XLSX = await import('xlsx');
  const rows = excelRows(list);
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  // Each column as wide as its longest cell, within reason.
  sheet['!cols'] = list.columns.map((_, col) => ({
    wch: Math.min(48, Math.max(8, ...rows.map((r) => String(r[col] ?? '').length + 2))),
  }));
  const book = XLSX.utils.book_new();
  // A sheet name is at most 31 characters and has none of : \ / ? * [ ]
  XLSX.utils.book_append_sheet(book, sheet, list.title.replace(/[:\\/?*[\]]/g, ' ').slice(0, 31) || 'Sheet1');
  // The sheet opens right to left.
  book.Workbook = { ...(book.Workbook ?? {}), Views: [{ RTL: true }] };
  const bytes = XLSX.write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  download(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `${exportFileName(list)}.xlsx`);
}

/** Save a blob under a name, through a link the browser downloads. */
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const escapeHtml = (value: unknown) =>
  String(value ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);

/** The print-ready page: an RTL table whose header repeats on every page. */
export function printHtml<T>(list: ListExport<T>, fonts: { css: string; family: string } = { css: '', family: '' }): string {
  const landscape = list.landscape ?? list.columns.length > 6;
  const figure = (kind: ExportColumn<unknown>['kind']) => kind === 'money' || kind === 'number';
  const head = list.columns
    .map((c) => `<th${figure(c.kind) ? ' class="n"' : ''}>${escapeHtml(c.header)}</th>`)
    .join('');
  const body = list.rows
    .map(
      (row, i) =>
        `<tr><td class="c">${(i + 1).toLocaleString('fa-IR')}</td>${list.columns
          .map((c) => `<td${figure(c.kind) ? ' class="n"' : ''}>${escapeHtml(printCell(c.value(row, i), c.kind))}</td>`)
          .join('')}</tr>`,
    )
    .join('');
  const sub = [list.subtitle, `${list.rows.length.toLocaleString('fa-IR')} ردیف`, `تاریخ: ${formatJalaliDate(new Date())}`]
    .filter(Boolean)
    .map(escapeHtml)
    .join(' — ');
  return `<!doctype html>
<html lang="fa" dir="rtl"><head><meta charset="utf-8">
<title>${escapeHtml(exportFileName(list))}</title>
<style>
${fonts.css}
  @page { size: A4${landscape ? ' landscape' : ''}; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font-family: ${fonts.family ? `${fonts.family}, ` : ''}Vazirmatn, Tahoma, sans-serif; direction: rtl; color: #111; margin: 0; }
  h1 { font-size: 17px; margin: 0 0 4px; }
  .sub { font-size: 11px; color: #555; margin-bottom: 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 10.5px; }
  th, td { border: 1px solid #bbb; padding: 4px 6px; text-align: right; vertical-align: top; }
  th { background: #f1f1f1; font-weight: 700; }
  td.c { text-align: center; white-space: nowrap; color: #666; }
  td.n, th.n { text-align: left; white-space: nowrap; }
  tbody tr:nth-child(even) { background: #fafafa; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; }
</style></head>
<body>
  <h1>${escapeHtml(list.title)}</h1>
  <div class="sub">${sub}</div>
  <table>
    <thead><tr><th style="width:1%">ردیف</th>${head}</tr></thead>
    <tbody>${body || `<tr><td colspan="${list.columns.length + 1}" class="c">ردیفی نیست.</td></tr>`}</tbody>
  </table>
</body></html>`;
}

/** The page's own web fonts (the app's Vazirmatn), for the printout to use. */
function pageFonts(): { css: string; family: string } {
  let css = '';
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue; // another origin's sheet
    }
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSFontFaceRule) css += `${rule.cssText}\n`;
    }
  }
  return { css, family: getComputedStyle(document.body).fontFamily };
}

/**
 * Print the list from a hidden frame (no popup to block); the print dialog
 * offers «Save as PDF», with the file named after the list.
 */
export function printList<T>(list: ListExport<T>): void {
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;width:0;height:0;border:0;left:0;bottom:0;visibility:hidden';
  document.body.appendChild(frame);
  const win = frame.contentWindow;
  const doc = frame.contentDocument;
  if (!win || !doc) {
    frame.remove();
    return;
  }
  // The page's title names the PDF; the browser takes it from the top document.
  const title = document.title;
  doc.open();
  doc.write(printHtml(list, pageFonts()));
  doc.close();
  const cleanup = () => {
    document.title = title;
    setTimeout(() => frame.remove(), 1000);
  };
  const print = async () => {
    try {
      await doc.fonts?.ready;
    } catch {
      /* print with whatever font there is */
    }
    document.title = exportFileName(list);
    win.addEventListener('afterprint', cleanup, { once: true });
    win.focus();
    win.print();
    // Browsers that print without blocking or without afterprint.
    setTimeout(cleanup, 60_000);
  };
  setTimeout(print, 50);
}
