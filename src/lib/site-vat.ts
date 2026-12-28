import { SALES_VAT_CATEGORY } from '@/lib/profit-rows';
import { readSiteOrderData, siteVatLeft } from '@/lib/site-sale-data';
import { SNAPPPAY_ACCOUNT_TYPE, snappPayVatOn } from '@/lib/snapppay';

/**
 * Value added tax on a website sale (createSale's `vat`, docs/erp-prompt.md
 * §3.3), booked as Snapp Pay's is (src/lib/snapppay.ts):
 *
 *  - The order's totalAmount and paidAmount leave the VAT out: they are the
 *    goods, the freight and what was paid for them.
 *  - The VAT the customer paid is its own INCOME row, category
 *    SALES_VAT_CATEGORY, on the account the sale's money went into and linked
 *    to the order. It is owed to the tax office (vatPayable in
 *    src/lib/money-totals.ts), never revenue (src/lib/profit-rows.ts), and never
 *    a payment toward the order's price.
 *  - A refund's VAT share comes back as an EXPENSE row of the same category,
 *    in proportion to what is left, the whole of what is left on the last one.
 *
 * Order.siteData keeps `vat` as the site sent it and `vatRefunded`, the VAT
 * share of the site's refunds so far: what is left of the VAT is the invoice's.
 * The rows hold what the ERP actually has of it: none for a sale recorded
 * unpaid.
 *
 * Server only (no 'use server'), inside the caller's transaction.
 */

// Plain functions the order page uses too.
export { siteVatLeft, siteVatRate } from '@/lib/site-sale-data';

/**
 * The VAT share of `amount` out of `of` when `left` VAT is in it: in
 * proportion, rounded, and the whole of `left` once `amount` takes all of `of`,
 * so the shares never sum past the VAT.
 */
export function vatShare(amount: number, of: number, left: number): number {
  if (!(amount > 0) || !(left > 0)) return 0;
  if (amount >= of) return left;
  return Math.min(left, Math.round((left * amount) / of));
}

/**
 * The VAT the ERP holds for a website order: its SALES_VAT_CATEGORY rows, in
 * Toman. Rows on the Snapp Pay account are Snapp Pay's share's (snappPayVatOn).
 */
export async function vatHeldOn(client: any, orderId: string): Promise<number> {
  const rows = await client.transaction.findMany({
    where: {
      orderId,
      category: SALES_VAT_CATEGORY,
      type: { in: ['INCOME', 'EXPENSE'] },
      NOT: { account: { type: SNAPPPAY_ACCOUNT_TYPE } },
    },
    select: { type: true, amountInToman: true, amount: true },
  });
  return rows.reduce(
    (sum: number, row: any) => sum + (row.type === 'INCOME' ? 1 : -1) * Number(row.amountInToman ?? row.amount),
    0,
  );
}

/** True for a money row that is VAT, not a payment toward an order's price. */
export function isVatRow(row: { category?: string | null }): boolean {
  return row.category === SALES_VAT_CATEGORY;
}

/**
 * The VAT on an order's invoice and how much of it was paid: the VAT on its
 * Snapp Pay share, paid with it, and a website sale's, paid as far as the ERP
 * holds it. A cancelled website sale keeps only the VAT still held.
 */
export async function orderVatOn(client: any, orderId: string): Promise<{ amount: number; paid: number }> {
  const snappPay = await snappPayVatOn(client, orderId);
  const order = await client.order.findUnique({
    where: { id: orderId },
    select: { status: true, siteReference: true, siteData: true },
  });
  const data = order?.siteReference ? readSiteOrderData(order.siteData) : null;
  if (!data || !((data.vat ?? 0) > 0)) return { amount: snappPay, paid: snappPay };
  const held = await vatHeldOn(client, orderId);
  const amount = order.status === 'CANCELLED' ? held : siteVatLeft(data);
  return { amount: snappPay + amount, paid: snappPay + held };
}
