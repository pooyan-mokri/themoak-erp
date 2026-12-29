'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { ArrowRight, Printer, RotateCcw, RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { formatJalaliDate, formatJalaliDateTime } from '@/lib/date-utils';
import { mayAttachReceipt } from '@/lib/receipt-ref';
import { TransactionReceipt } from '@/components/accounting/transaction-receipt';
import { WEBSITE_ORDER_LOCKED, formatShipTo, type SiteOrderData } from '@/lib/site-sale-data';
import { exchangeSettlement, orderTotals } from '@/lib/order-balance';
import { orderStatusLabel } from '@/lib/order-status';
import { can } from '@/lib/permissions';

import { InvoiceGenerator } from './invoice-generator';
import { ReturnItemDialog } from './return-item-dialog';
import { ExchangeItemDialog } from './exchange-item-dialog';
import { SnappPayCorrectionDialog } from './snapppay-correction-dialog';
import { SnappPayTrackingCode } from './snapppay-tracking-code';
import { SiteOrderCard, type SiteRefundRow } from './site-order-card';

type Customer = {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  address?: string;
  notes?: string;
  wooId?: number;
  taxId?: string;
  segment?: string;
  creditLimit?: number;
  commissionRate?: number;
  createdAt: Date;
  updatedAt: Date;
  type: string;
  paymentTerms: number;
};

type Product = {
  id: string;
  name: string;
  sku: string;
  costPrice: number;
  sellPrice: number;
  image?: string;
  wooId?: number;
  barcode?: string;
  createdAt: Date;
  updatedAt: Date;
  productType: string;
};

type OrderItem = {
  id: string;
  orderId: string;
  productId: string;
  warehouseId?: string;
  quantity: number;
  price: number;
  status: string;
  product: Product;
  warehouse?: { id: string; name: string; isVirtual: boolean };
  isExchangeDerived?: boolean;
  remainingQuantity?: number;
  returnedQuantity?: number;
  exchangedQuantity?: number;
};

type Account = {
  id: string;
  name: string;
  type: string;
  currency: string;
  balance: number;
  createdAt: Date;
  updatedAt: Date;
};

type Transaction = {
  id: string;
  amount: number;
  description?: string;
  date: Date;
  createdAt: Date;
  updatedAt: Date;
  account?: Account;
};

type OrderWithDetails = {
  id: string;
  number: number;
  createdAt: Date;
  updatedAt: Date;
  wooId?: number;
  customerId?: string;
  status: string;
  totalAmount: number;
  transactionId?: string;
  discount?: number;
  paidAmount?: number;
  paymentStatus: string;
  invoiceId?: string;
  siteReference?: string;
  siteData?: SiteOrderData;
  siteRefunds?: SiteRefundRow[];
  customer?: Customer;
  items: OrderItem[];
  transaction?: Transaction;
  received?: Array<{ id: string; date: Date; amountInToman: number; receiptUrl?: string; accountName?: string }>;
  invoice?: any;
  isConsignmentSale?: boolean;
  /** The share paid with Snapp Pay installments (src/lib/snapppay.ts). */
  snappPay?: {
    trackingCode: string | null;
    baseAmount: number;
    feeAmount: number;
    vatRate: number;
    chargedAmount: number;
    vatAmount: number;
    commissionRate: number;
    commissionVatRate: number;
    commissionAmount: number;
    commissionVatAmount: number;
    netAmount: number;
    installments: number;
    expectedPayoutDate: Date;
    settledAt: Date | null;
  };
  commissions?: Array<{
    id: string;
    commissionRate: number;
    orderAmount: number;
    commissionAmount: number;
    isPaid: boolean;
  }>;
};

interface OrderDetailsProps {
  order: OrderWithDetails;
  accounts: Array<{
    id: string;
    name: string;
    currency: string;
  }>;
  warehouses: Array<{
    id: string;
    name: string;
  }>;
  returns?: Array<any>;
  exchanges?: Array<any>;
  role: string | null;
}

export function OrderDetails({ order, accounts, warehouses, returns = [], exchanges = [], role }: OrderDetailsProps) {
  const router = useRouter();
  const [returnDialogOpen, setReturnDialogOpen] = useState(false);
  const [exchangeDialogOpen, setExchangeDialogOpen] = useState(false);
  const [selectedItem, setSelectedItem] = useState<OrderDetailsProps['order']['items'][0] | undefined>(undefined);

  const handleReturnClick = (item: OrderDetailsProps['order']['items'][0]) => {
    setSelectedItem(item);
    setReturnDialogOpen(true);
  };

  const handleExchangeClick = (item: OrderDetailsProps['order']['items'][0]) => {
    setSelectedItem(item);
    setExchangeDialogOpen(true);
  };

  // A website order ships to the address sent with it, not necessarily the customer's latest one.
  const customerAddress = (order.siteReference && formatShipTo(order.siteData?.shipTo)) || order.customer?.address;

  // The bill as the invoice shows it (src/lib/order-balance.ts).
  const totals = orderTotals(order);
  // What became of each exchange's difference. What went to the customer's credit account is on
  // the exchange; an older exchange left it on the order, so of a cheaper one's difference that was
  // not paid back, what the order still holds beyond its net is credit, and the rest lowered the debt.
  let creditLeft = totals.credit;
  const settlements = new Map(
    exchanges.map((ex: any) => {
      const difference = Number(ex.priceDifference);
      const cash = ex.transaction ? Number(ex.transaction.amountInToman) : 0;
      const cashIn = ex.transaction?.type === 'INCOME' ? cash : 0;
      const cashOut = ex.transaction?.type === 'EXPENSE' ? cash : 0;
      let toCredit = Number(ex.toCredit ?? 0);
      if (!(toCredit > 0) && difference < 0) {
        toCredit = Math.min(Math.max(0, -difference - cashOut), creditLeft);
        creditLeft -= toCredit;
      }
      return [ex.id, exchangeSettlement({ difference, cashIn, cashOut, toCredit })] as const;
    }),
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Link href="/dashboard/sales/history">
            <Button variant="ghost" size="icon">
              <ArrowRight className="h-4 w-4" />
            </Button>
          </Link>
          <h1 className="text-3xl font-bold tracking-tight">سفارش #{order.number}</h1>
          <Badge variant={order.status === 'COMPLETED' ? 'default' : 'secondary'} className="mr-2">
            {orderStatusLabel(order.status)}
          </Badge>
          {order.isConsignmentSale && (
            <Badge variant="outline" className="mr-2 border-transparent bg-warning-soft text-warning">
              فروش امانی
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {order.invoice ? (
            <Link href={`/dashboard/sales/invoices/${order.invoice.id}`}>
              <Button variant="outline">
                مشاهده فاکتور
              </Button>
            </Link>
          ) : (
            <InvoiceGenerator orderId={order.id} />
          )}
          <Link href={`/dashboard/sales/orders/${order.id}/print`} target="_blank">
            <Button variant="outline">
              <Printer className="mr-2 h-4 w-4" />
              چاپ فاکتور
            </Button>
          </Link>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="md:col-span-2 space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>اقلام سفارش</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="space-y-4">
                {order.items.map((item) => (
                  <div key={item.id} className="flex flex-wrap items-center justify-between gap-y-3 border-b pb-4 last:border-0 last:pb-0">
                    <div className="flex items-center gap-4 flex-1 min-w-[12rem]">
                      <div className="h-12 w-12 bg-muted rounded-md flex items-center justify-center text-xs text-muted-foreground">
                        {item.product.image ? 'تصویر' : 'بدون تصویر'}
                      </div>
                      <div className="flex-1">
                        <div className="font-medium">{item.product.name}</div>
                        <div className="text-sm text-muted-foreground">کد: {item.product.sku}</div>
                        <div className="text-sm text-muted-foreground">
                          انبار: {item.warehouse?.name || '—'}
                        </div>
                      </div>
                    </div>
                    <div className="text-left ml-4">
                      <div className="font-medium">{Number(item.price).toLocaleString('fa-IR')} تومان</div>
                      <div className="text-sm text-muted-foreground">x {item.quantity.toLocaleString('fa-IR')}</div>
                    </div>
                    <div className="flex flex-wrap gap-2 mr-4 items-center">
                      {(item.status || 'PENDING') === 'RETURNED' && (
                        <Badge variant="destructive" className="ml-2">عودت شده</Badge>
                      )}
                      {(item.status || 'PENDING') === 'EXCHANGED' && (
                        <Badge variant="secondary" className="ml-2">تعویض شده</Badge>
                      )}
                      {item.isExchangeDerived && (
                        <Badge variant="outline" className="ml-2 border-transparent bg-brand-soft text-brand">حاصل تعویض</Badge>
                      )}
                      {(item.remainingQuantity !== undefined && item.remainingQuantity < item.quantity) && (
                        <Badge variant="outline" className="ml-2">
                          باقی‌مانده: {item.remainingQuantity.toLocaleString('fa-IR')} از {item.quantity.toLocaleString('fa-IR')}
                        </Badge>
                      )}
                      {order.siteReference ? (
                        <span className="max-w-[16rem] text-xs text-muted-foreground">{WEBSITE_ORDER_LOCKED}</span>
                      ) : (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => handleReturnClick(item)}
                            disabled={
                              (item.status || 'PENDING') === 'RETURNED' ||
                              (item.status || 'PENDING') === 'EXCHANGED' ||
                              (item.remainingQuantity !== undefined && item.remainingQuantity <= 0)
                            }
                          >
                            <RotateCcw className="w-4 h-4 ml-1" />
                            عودت
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => handleExchangeClick(item)}
                            disabled={
                              (item.status || 'PENDING') === 'RETURNED' ||
                              (item.status || 'PENDING') === 'EXCHANGED' ||
                              !!item.isExchangeDerived ||
                              (item.remainingQuantity !== undefined && item.remainingQuantity <= 0)
                            }
                            title={item.isExchangeDerived ? 'این آیتم حاصل یک تعویض است و دوباره قابل تعویض نیست.' : undefined}
                          >
                            <RefreshCw className="w-4 h-4 ml-1" />
                            تعویض
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              <Separator className="my-4" />
              <div className="space-y-1">
                <div className="flex justify-between items-center">
                  <span>جمع کل</span>
                  <span>{totals.gross.toLocaleString('fa-IR')} تومان</span>
                </div>
                {totals.discount > 0 && (
                  <div className="flex justify-between items-center text-danger">
                    <span>تخفیف</span>
                    <span>-{totals.discount.toLocaleString('fa-IR')} تومان</span>
                  </div>
                )}
                <div className="flex justify-between items-center font-bold text-lg">
                  <span>مبلغ قابل پرداخت</span>
                  <span>{totals.net.toLocaleString('fa-IR')} تومان</span>
                </div>
                <div className="flex justify-between items-center text-muted-foreground">
                  <span>پرداخت‌شده</span>
                  <span>{totals.paid.toLocaleString('fa-IR')} تومان</span>
                </div>
                {totals.credit > 0 ? (
                  <div className="flex justify-between items-center font-medium text-success">
                    <span>بستانکار</span>
                    <span>{totals.credit.toLocaleString('fa-IR')} تومان</span>
                  </div>
                ) : (
                  <div className={`flex justify-between items-center font-medium ${totals.remaining > 0 ? 'text-danger' : ''}`}>
                    <span>باقی‌مانده</span>
                    <span>{totals.remaining.toLocaleString('fa-IR')} تومان</span>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>

          {order.siteReference && (
            <SiteOrderCard reference={order.siteReference} data={order.siteData} refunds={order.siteRefunds ?? []} />
          )}

          {(returns.length > 0 || exchanges.length > 0) && (
            <Card>
              <CardHeader>
                <CardTitle>تاریخچه عودت‌ها و تعویض‌ها</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                {returns.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-sm font-semibold text-muted-foreground">عودت‌ها</div>
                    {returns.map((ret: any) => (
                      <div key={ret.id} className="flex flex-col gap-1 border-b pb-2 last:border-0 last:pb-0">
                        <div className="flex justify-between">
                          <span className="font-medium">
                            {ret.orderItem?.product?.name || '—'}
                          </span>
                          <span className="text-sm">{formatJalaliDateTime(ret.createdAt)}</span>
                        </div>
                        <div className="flex justify-between text-sm text-muted-foreground">
                          <span>تعداد: {ret.quantity}</span>
                          <span>وجه پس‌داده‌شده: {Number(ret.transaction?.amountInToman ?? 0).toLocaleString('fa-IR')} تومان</span>
                        </div>
                        {ret.reason && (
                          <div className="text-sm text-muted-foreground">دلیل: {ret.reason}</div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {exchanges.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-sm font-semibold text-muted-foreground">تعویض‌ها</div>
                    {exchanges.map((ex: any) => (
                      <div key={ex.id} className="flex flex-col gap-1 border-b pb-2 last:border-0 last:pb-0">
                        <div className="flex justify-between">
                          <span className="font-medium">
                            {ex.originalItem?.product?.name || '—'} × {ex.quantity} ← {ex.issuedNames || ex.exchangeItem?.product?.name || '—'}
                          </span>
                          <span className="text-sm">{formatJalaliDateTime(ex.createdAt)}</span>
                        </div>
                        <div className="flex justify-between text-sm text-muted-foreground">
                          <span>تعداد پس‌داده‌شده: {ex.quantity}</span>
                          <span className="flex flex-col items-end">
                            {(settlements.get(ex.id) ?? []).length === 0 && 'بدون مابه‌التفاوت'}
                            {(settlements.get(ex.id) ?? []).map((part) => (
                              <span key={part.label}>
                                {part.label}: {Math.round(part.amount).toLocaleString('fa-IR')} تومان
                              </span>
                            ))}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          )}
        </div>

        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>اطلاعات مشتری</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              <div className="flex justify-between">
                <span className="text-muted-foreground">نام:</span>
                <span className="font-medium">{order.customer?.name || 'مشتری عمومی'}</span>
              </div>
              {order.customer?.phone && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">تلفن:</span>
                  <span className="font-medium">{order.customer.phone}</span>
                </div>
              )}
              {customerAddress && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">آدرس:</span>
                  <span className="font-medium text-right max-w-[200px] truncate">{customerAddress}</span>
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>اطلاعات پرداخت</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              <div className="flex justify-between">
                <span className="text-muted-foreground">تاریخ:</span>
                <span className="font-medium">{formatJalaliDateTime(order.createdAt)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">روش پرداخت:</span>
                <span className="font-medium">
                    {order.transaction?.account?.name || 'نامشخص'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">شماره تراکنش:</span>
                <span className="font-medium text-xs font-mono">{order.transactionId?.slice(-8) || '-'}</span>
              </div>
              {order.snappPay && (
                <div className="pt-2 border-t space-y-1 text-sm">
                  <div className="text-muted-foreground">
                    اسنپ‌پی — {order.snappPay.installments.toLocaleString('fa-IR')} قسط
                  </div>
                  <SnappPayTrackingCode orderId={order.id} code={order.snappPay.trackingCode} canEdit={can(role, 'finance.manage')} />
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">سهم اسنپ‌پی از مبلغ کالا:</span>
                    <span className="tabular-nums">{order.snappPay.baseAmount.toLocaleString('fa-IR')}</span>
                  </div>
                  {order.snappPay.feeAmount > 0 && (
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">+ کارمزد اسنپ‌پی (به عهدهٔ مشتری):</span>
                      <span className="tabular-nums">{order.snappPay.feeAmount.toLocaleString('fa-IR')}</span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">
                      + مالیات بر ارزش افزوده {order.snappPay.vatRate.toLocaleString('fa-IR')}٪ (سهم سامانهٔ مودیان):
                    </span>
                    <span className="tabular-nums">{order.snappPay.vatAmount.toLocaleString('fa-IR')}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">پرداخت مشتری به اسنپ‌پی:</span>
                    <span className="tabular-nums">{order.snappPay.chargedAmount.toLocaleString('fa-IR')}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">کمیسیون و مالیات آن:</span>
                    <span className="tabular-nums">
                      − {(order.snappPay.commissionAmount + order.snappPay.commissionVatAmount).toLocaleString('fa-IR')}
                    </span>
                  </div>
                  <div className="flex justify-between font-medium">
                    <span>واریزی اسنپ‌پی:</span>
                    <span className="tabular-nums">{order.snappPay.netAmount.toLocaleString('fa-IR')}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">تسویه:</span>
                    <span>
                      {order.snappPay.settledAt
                        ? `واریز شد ${formatJalaliDate(order.snappPay.settledAt)}`
                        : `در انتظار، ${formatJalaliDate(order.snappPay.expectedPayoutDate)}`}
                    </span>
                  </div>
                  {can(role, 'finance.manage') &&
                    order.status !== 'CANCELLED' &&
                    !order.snappPay.settledAt &&
                    returns.length === 0 &&
                    exchanges.length === 0 && (
                      <div className="pt-1">
                        <SnappPayCorrectionDialog orderId={order.id} sale={order.snappPay} />
                      </div>
                    )}
                </div>
              )}
              {order.received && order.received.length > 0 && (
                <div className="pt-2 border-t space-y-1">
                  <div className="text-sm text-muted-foreground">دریافت‌ها و رسیدها:</div>
                  {order.received.map((row) => (
                    <div key={row.id} className="flex items-center justify-between gap-2 text-sm">
                      <span className="min-w-0 truncate">
                        {formatJalaliDate(row.date)} · {row.amountInToman.toLocaleString('fa-IR')} تومان
                        {row.accountName ? ` · ${row.accountName}` : ''}
                      </span>
                      <TransactionReceipt
                        transactionId={row.id}
                        receiptUrl={row.receiptUrl}
                        canAttach={mayAttachReceipt(role, { type: 'INCOME', orderId: order.id })}
                        canReplace={role === 'ADMIN'}
                      />
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {selectedItem && (
        <>
          <ReturnItemDialog
            open={returnDialogOpen}
            onOpenChange={setReturnDialogOpen}
            orderId={order.id}
            orderItem={{
              id: selectedItem.id,
              product: {
                id: selectedItem.product.id,
                name: selectedItem.product.name,
              },
              quantity: selectedItem.quantity,
              remainingQuantity: selectedItem.remainingQuantity ?? selectedItem.quantity,
              price: Number(selectedItem.price),
            }}
            accounts={accounts}
            warehouses={warehouses}
            onSuccess={() => {
              router.refresh();
            }}
          />
          <ExchangeItemDialog
            open={exchangeDialogOpen}
            onOpenChange={setExchangeDialogOpen}
            orderId={order.id}
            hasCustomer={!!order.customerId}
            originalItem={{
              id: selectedItem.id,
              product: {
                id: selectedItem.product.id,
                name: selectedItem.product.name,
                sku: selectedItem.product.sku || '',
              },
              quantity: selectedItem.quantity,
              remainingQuantity: selectedItem.remainingQuantity ?? selectedItem.quantity,
              price: Number(selectedItem.price),
            }}
            accounts={accounts}
            warehouses={warehouses}
            onSuccess={() => {
              router.refresh();
            }}
          />
        </>
      )}
    </div>
  );
}
