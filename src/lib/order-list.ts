import { formatJalaliDateTime } from '@/lib/date-utils';
import { orderTotals } from '@/lib/order-balance';
import { orderStatusLabel } from '@/lib/order-status';

/**
 * The sales history list: its filters and its Excel rows, computed here so
 * the table and the export show the same figures.
 * Pure (no server imports), so the list component and the tests share it.
 */

type ListedOrder = {
  number: number;
  createdAt: Date | string;
  status: string;
  paymentStatus: string;
  totalAmount: unknown;
  discount?: unknown;
  paidAmount?: unknown;
  wooId?: number | null;
  siteReference?: string | null;
  customer?: { name?: string | null } | null;
  tags?: string[] | null;
  items: Array<{ quantity: number; warehouse?: { id: string } | null }>;
};

type Money = Pick<ListedOrder, 'totalAmount' | 'discount' | 'paidAmount' | 'wooId' | 'siteReference'>;

/** The price after the discount (src/lib/order-balance.ts, as on the order page and the invoice). */
export function orderFinalAmount(order: Money): number {
  return orderTotals(order).net;
}

/** What is still owed on an order (src/lib/order-balance.ts); nothing on a cancelled order. */
export function orderRemaining(order: Money & Pick<ListedOrder, 'status'>): number {
  if (order.status === 'CANCELLED') return 0;
  return orderTotals(order).remaining;
}

export type OrderFilters = {
  from?: Date;
  to?: Date;
  customer?: string;
  paymentStatus?: string;
  minAmount?: string;
  maxAmount?: string;
  warehouse?: string;
  /** Tags the order must carry, every one of them. */
  tags?: string[];
};

/** The orders the advanced filter keeps. Days are the viewer's own calendar days. */
export function filterOrders<T extends ListedOrder>(orders: T[], filters: OrderFilters): T[] {
  const { from, to, customer, paymentStatus = 'all', minAmount, maxAmount, warehouse = 'all', tags = [] } = filters;
  return orders.filter((order) => {
    if (from) {
      const start = new Date(from); start.setHours(0, 0, 0, 0);
      if (new Date(order.createdAt) < start) return false;
    }
    if (to) {
      const end = new Date(to); end.setHours(23, 59, 59, 999);
      if (new Date(order.createdAt) > end) return false;
    }
    if (customer && !order.customer?.name?.toLowerCase().includes(customer.toLowerCase())) return false;
    if (paymentStatus !== 'all' && order.paymentStatus !== paymentStatus) return false;
    const finalAmount = orderFinalAmount(order);
    if (minAmount && finalAmount < Number(minAmount)) return false;
    if (maxAmount && finalAmount > Number(maxAmount)) return false;
    if (warehouse !== 'all' && !order.items.some((item) => item.warehouse?.id === warehouse)) return false;
    if (tags.length > 0) {
      const carried = new Set((order.tags ?? []).map(normalizeTag));
      if (!tags.every((tag) => carried.has(normalizeTag(tag)))) return false;
    }
    return true;
  });
}

/** A tag as compared: trimmed, case and Arabic ي/ك folded, a leading # dropped. */
function normalizeTag(tag: string): string {
  return tag.trim().replace(/^#+/, '').replace(/ي/g, 'ی').replace(/ك/g, 'ک').toLowerCase();
}

/**
 * The search box: the order's number, its customer's name, or one of its tags
 * holds the text. «#12» finds order 12 and the tags that hold «12»; Persian
 * digits are read as digits.
 */
export function orderMatchesSearch(order: Pick<ListedOrder, 'number' | 'customer' | 'tags'>, query: string): boolean {
  const q = normalizeTag(query.replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))));
  if (!q) return true;
  if (String(order.number).includes(q)) return true;
  if (normalizeTag(order.customer?.name || 'مشتری عمومی').includes(q)) return true;
  return (order.tags ?? []).some((tag) => normalizeTag(tag).includes(q));
}

/** Every tag on these orders, the most used first, each with how many orders carry it. */
export function orderTagCounts(orders: Array<Pick<ListedOrder, 'tags'>>): Array<{ tag: string; count: number }> {
  const counts = new Map<string, { tag: string; count: number }>();
  for (const order of orders) {
    // An order counts once per tag, however it was typed on it.
    const seen = new Set<string>();
    for (const tag of order.tags ?? []) {
      const key = normalizeTag(tag);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const entry = counts.get(key);
      if (entry) entry.count += 1;
      else counts.set(key, { tag: tag.trim().replace(/^#+/, ''), count: 1 });
    }
  }
  return Array.from(counts.values()).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'fa'));
}

/** One order as a row of the Excel export. */
export function orderExportRow(order: ListedOrder) {
  return {
    'شماره سفارش': order.number,
    'مشتری': order.customer?.name || 'مشتری عمومی',
    'مبلغ کل (تومان)': Number(order.totalAmount),
    'تخفیف (تومان)': Number(order.discount || 0),
    'مبلغ پرداختی (تومان)': Number(order.paidAmount || 0),
    'باقیمانده (تومان)': orderRemaining(order),
    'وضعیت پرداخت': order.paymentStatus === 'PAID' ? 'پرداخت شده' :
                    order.paymentStatus === 'PARTIAL' ? 'پرداخت جزئی' : 'پرداخت نشده',
    'تعداد اقلام': order.items.reduce((acc, item) => acc + item.quantity, 0),
    'وضعیت سفارش': orderStatusLabel(order.status),
    'تاریخ': formatJalaliDateTime(order.createdAt),
    'منبع': order.siteReference ? 'سایت' : order.wooId ? 'WooCommerce' : 'سیستم',
  };
}
