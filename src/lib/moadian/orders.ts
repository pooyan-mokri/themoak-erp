import { orderTotals } from '@/lib/order-balance';
import { MoadianBuildError, type MoadianInvoicePayload, type MoadianOrderSource } from './invoice';

/**
 * Which sales go to سامانه مودیان, and what each one's invoice is built from
 * (server-only). For now: store sales with a Snapp Pay share.
 */

// Prisma's client or a transaction (the repo passes either as any).
type Client = any;

/** Statuses of an invoice that stands (or may yet): a new one for the order would duplicate it. */
export const LIVE_STATUSES = ['PENDING', 'SEND_ERROR', 'IN_PROGRESS', 'SUCCESS'];
/** Sent, and not yet known to be accepted or refused. */
export const OPEN_STATUSES = ['PENDING', 'SEND_ERROR', 'IN_PROGRESS'];

export async function loadMoadianSource(client: Client, orderId: string): Promise<MoadianOrderSource> {
  const order = await client.order.findUnique({
    where: { id: orderId },
    include: {
      snappPay: true,
      commissions: { select: { id: true } },
      items: {
        orderBy: { id: 'asc' },
        include: {
          product: { select: { name: true, taxGoodsId: true } },
          returns: { select: { quantity: true } },
          exchanges: { select: { quantity: true } },
        },
      },
    },
  });
  if (!order) throw new MoadianBuildError('سفارش پیدا نشد.');
  if (order.status === 'CANCELLED') throw new MoadianBuildError('سفارش لغو شده است.');
  if (!order.snappPay) throw new MoadianBuildError('این سفارش پرداخت اسنپ‌پی ندارد.');
  if (order.siteReference || order.wooId != null || order.commissions.length) {
    throw new MoadianBuildError('فقط فروش حضوری صندوق به سامانهٔ مودیان فرستاده می‌شود.');
  }
  const lines = order.items.map((item: any) => ({
    name: item.product.name,
    quantity: Math.max(
      0,
      item.quantity - item.returns.reduce((sum: number, r: any) => sum + r.quantity, 0) - item.exchanges.reduce((sum: number, r: any) => sum + r.quantity, 0),
    ),
    unitPrice: Number(item.price),
    goodsId: item.product.taxGoodsId,
  }));
  const totals = orderTotals(order);
  const linesTotal = lines.reduce((sum: number, line: { quantity: number; unitPrice: number }) => sum + line.quantity * line.unitPrice, 0);
  if (Math.abs(linesTotal - totals.gross) > 1) {
    throw new MoadianBuildError(
      `جمع اقلام سفارش (${Math.round(linesTotal).toLocaleString('fa-IR')}) با مبلغ آن (${Math.round(totals.gross).toLocaleString('fa-IR')}) نمی‌خواند.`,
    );
  }
  return {
    orderNumber: order.number,
    issuedAt: order.createdAt,
    lines,
    discount: totals.discount,
    snappBase: Number(order.snappPay.baseAmount),
    vatRate: Number(order.snappPay.vatRate),
    snappFee: Number(order.snappPay.feeAmount ?? 0),
  };
}

/** The invoice JSON as stored on a MoadianInvoice row. */
export function storedPayload(value: unknown): MoadianInvoicePayload {
  return value as unknown as MoadianInvoicePayload;
}
