import { test } from 'node:test';
import assert from 'node:assert/strict';
import { excelCell, excelRows, exportFileName, printCell, printHtml, type ListExport } from '@/lib/list-export';

type Row = { name: string; phone?: string; total: number; at: Date; note?: string | null };

const list: ListExport<Row> = {
  title: 'مشتریان',
  columns: [
    { header: 'نام', value: (r) => r.name },
    { header: 'تلفن', value: (r) => r.phone },
    { header: 'جمع (تومان)', value: (r) => r.total, kind: 'money' },
    { header: 'تاریخ', value: (r) => r.at, kind: 'date' },
    { header: 'یادداشت', value: (r) => r.note },
  ],
  rows: [
    { name: 'سینا <b>', phone: '09121084435', total: 1_250_000.4, at: new Date('2026-12-12T08:00:00Z'), note: null },
    { name: 'سارا', total: 0, at: new Date('2026-03-21T08:00:00Z') },
  ],
};

test('Excel: a header row, numbers as numbers, phones as text, Jalali dates in Latin digits', () => {
  const rows = excelRows(list);
  assert.deepEqual(rows[0], ['نام', 'تلفن', 'جمع (تومان)', 'تاریخ', 'یادداشت']);
  assert.deepEqual(rows[1], ['سینا <b>', '09121084435', 1_250_000.4, '1405/09/21', '']);
  assert.deepEqual(rows[2], ['سارا', '', 0, '1405/01/01', '']);
});

test('cells: booleans, numeric strings for figures, an ISO date string', () => {
  assert.equal(excelCell(true, undefined), 'بله');
  assert.equal(excelCell('1200', 'money'), 1200);
  assert.equal(excelCell('1200', 'text'), '1200');
  assert.equal(excelCell('2026-12-12T08:00:00.000Z', 'date'), '1405/09/21');
  assert.equal(excelCell(Number.NaN, 'number'), '');
  assert.equal(printCell(1_250_000.4, 'money'), '۱٬۲۵۰٬۰۰۰');
  assert.equal(printCell(null, 'text'), '-');
  assert.equal(printCell(new Date('2026-12-12T08:00:00Z'), 'date'), '۱۴۰۵/۰۹/۲۱');
});

test('the printout: escaped, numbered, RTL, landscape only when wide', () => {
  const html = printHtml(list);
  assert.match(html, /<html lang="fa" dir="rtl">/);
  assert.match(html, /سینا &lt;b&gt;/);
  assert.doesNotMatch(html, /سینا <b>/);
  assert.match(html, /<td class="c">۱<\/td>/);
  assert.match(html, /<td class="c">۲<\/td>/);
  assert.match(html, /size: A4; margin/);
  const wide = printHtml({ ...list, columns: [...list.columns, ...list.columns] });
  assert.match(wide, /size: A4 landscape/);
  assert.match(printHtml({ ...list, rows: [] }), /ردیفی نیست/);
});

test('file names: the title and the date, nothing a file system refuses', () => {
  assert.match(exportFileName(list), /^مشتریان-\d{4}-\d{2}-\d{2}$/);
  assert.equal(exportFileName({ title: 'x', fileName: 'a/b: c' }), 'a-b-c');
});

test('file names: no zero-width non-joiner, which browsers turn into «_»', () => {
  assert.match(exportFileName({ title: 'فرصت‌های فروش' }), /^فرصتهای-فروش-\d{4}/);
});
