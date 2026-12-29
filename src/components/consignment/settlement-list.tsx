'use client';

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CheckCheck, Trash2 } from 'lucide-react';
import { useMemo, useState, useTransition } from 'react';
import { toast } from 'sonner';
import { useRouter } from 'next/navigation';
import { PaymentModal } from './payment-modal';
import { deleteConsignmentOrder, markSettlementPaidOutside } from '@/actions/consignment';
import { formatJalaliDate } from '@/lib/date-utils';
import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportColumn } from '@/lib/list-export';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

interface SettlementListProps {
  settlements: any[];
  accounts: any[];
  /** Admins may close an invoice whose money came in outside the ERP. */
  isAdmin?: boolean;
}

const ALL_CHANNELS = 'ALL';

const statusLabel = (s: any) =>
  s.remainingAmount <= 0.01 ? 'پرداخت شده' : Number(s.paidAmount) > 0 ? 'پرداخت جزئی' : 'پرداخت نشده';

const exportColumns: ExportColumn<any>[] = [
  { header: 'شماره فاکتور', value: (s) => s.number, kind: 'number' },
  { header: 'همکار', value: (s) => s.customer?.name || 'ناشناس' },
  { header: 'کانال فروش', value: (s) => s.channelName },
  { header: 'تاریخ', value: (s) => s.createdAt, kind: 'date' },
  { header: 'اقلام', value: (s) => s.items.map((item: any) => `${item.product?.name ?? ''} × ${item.soldQuantity}`).join('، ') },
  { header: 'فروش ناخالص (تومان)', value: (s) => Number(s.grossAmount), kind: 'money' },
  { header: 'سهم همکار (تومان)', value: (s) => Number(s.commissionAmount), kind: 'money' },
  { header: 'نرخ کمیسیون (٪)', value: (s) => Number(s.commissionRate) || null, kind: 'number' },
  { header: 'سهم ما (تومان)', value: (s) => Number(s.totalAmount), kind: 'money' },
  { header: 'پرداخت شده (تومان)', value: (s) => Number(s.paidAmount), kind: 'money' },
  { header: 'باقی (تومان)', value: (s) => Number(s.remainingAmount), kind: 'money' },
  { header: 'وضعیت', value: statusLabel },
];

export function SettlementList({ settlements, accounts, isAdmin = false }: SettlementListProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [channel, setChannel] = useState(ALL_CHANNELS);

  // The channels these invoices were sold through, in the order they appear.
  const channels = useMemo(
    () => [...new Set(settlements.map((s) => s.channelName).filter(Boolean))] as string[],
    [settlements],
  );
  const shown = channel === ALL_CHANNELS ? settlements : settlements.filter((s) => s.channelName === channel);

  const handleSettledOutside = (orderId: string, orderNumber: number, remaining: number) => {
    if (
      !confirm(
        `فاکتور #${orderNumber} با مانده ${remaining.toLocaleString('fa-IR')} تومان «پرداخت‌شده» ثبت شود؟\n\n` +
          'هیچ پولی به هیچ حسابی اضافه نمی‌شود و انبار دست نمی‌خورد. فقط وقتی بزنید که این پول قبلاً دریافت شده و در موجودی حساب‌ها آمده است.',
      )
    )
      return;
    startTransition(async () => {
      const result = await markSettlementPaidOutside(orderId, remaining);
      if (result.success) {
        toast.success(result.message);
        router.refresh();
      } else {
        toast.error(result.message || 'خطا در ثبت تسویه');
      }
    });
  };

  const handleDelete = (orderId: string, orderNumber: number) => {
    if (
      !confirm(
        `فاکتور #${orderNumber} حذف شود؟ کالاها به انبار همکار برمی‌گردد و پرداخت‌ها و هزینه‌های ثبت‌شده بازگردانده می‌شود. این عمل غیرقابل بازگشت است.`,
      )
    )
      return;
    startTransition(async () => {
      const result = await deleteConsignmentOrder(orderId);
      if (result.success) {
        toast.success(result.message);
        router.refresh();
      } else {
        toast.error(result.message || 'خطا در حذف فاکتور');
      }
    });
  };

  return (
    <Card className="mt-6">
      <CardHeader className="flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle>تسویه‌های در انتظار پرداخت</CardTitle>
        <div className="flex items-center gap-2">
          {channels.length > 1 && (
            <Select value={channel} onValueChange={setChannel}>
              <SelectTrigger className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_CHANNELS}>همهٔ کانال‌ها</SelectItem>
                {channels.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <ExportMenu
            title="تسویه‌های در انتظار پرداخت"
            subtitle={channel === ALL_CHANNELS ? undefined : `کانال فروش: ${channel}`}
            columns={exportColumns}
            rows={shown}
          />
        </div>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="text-right">همکار</TableHead>
              <TableHead className="text-right">کانال فروش</TableHead>
              <TableHead className="text-right">تاریخ</TableHead>
              <TableHead className="text-right">اقلام</TableHead>
              <TableHead className="text-right">فروش ناخالص</TableHead>
              <TableHead className="text-right">سهم همکار</TableHead>
              <TableHead className="text-right">سهم ما</TableHead>
              <TableHead className="text-right">پرداخت/باقی</TableHead>
              <TableHead className="text-right">وضعیت</TableHead>
              <TableHead className="text-right">عملیات</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.length === 0 ? (
              <TableRow>
                <TableCell colSpan={10} className="text-center text-muted-foreground py-6">
                  هیچ تسویه‌ای در انتظار پرداخت نیست.
                </TableCell>
              </TableRow>
            ) : (
              shown.map((s) => {
                const fullyPaid = s.remainingAmount <= 0.01;
                return (
                  <TableRow key={s.id}>
                    <TableCell className="font-medium">
                      {s.customer?.name || 'ناشناس'}
                    </TableCell>
                    <TableCell className="text-xs">{s.channelName}</TableCell>
                    <TableCell className="text-xs">
                      {formatJalaliDate(s.createdAt)}
                    </TableCell>
                    <TableCell>
                      <div className="max-h-[100px] overflow-y-auto text-xs">
                        {s.items.map((item: any) => (
                          <div key={item.id}>
                            {item.product?.name} × {item.soldQuantity}
                            {item.soldQuantity !== item.quantity && (
                              <span className="text-muted-foreground"> (از {item.quantity}؛ بقیه برگشتی یا تعویضی)</span>
                            )}
                          </div>
                        ))}
                      </div>
                    </TableCell>
                    <TableCell className="text-xs">
                      {Number(s.grossAmount).toLocaleString('fa-IR')}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {Number(s.commissionAmount).toLocaleString('fa-IR')}
                      {s.commissionRate > 0 && (
                        <span className="block text-[10px]">({s.commissionRate}%)</span>
                      )}
                    </TableCell>
                    <TableCell className="font-medium text-green-700">
                      {Number(s.totalAmount).toLocaleString('fa-IR')}
                    </TableCell>
                    <TableCell className="text-xs">
                      <div>پرداخت: {Number(s.paidAmount).toLocaleString('fa-IR')}</div>
                      <div className="text-orange-600 font-medium">
                        باقی: {Number(s.remainingAmount).toLocaleString('fa-IR')}
                      </div>
                    </TableCell>
                    <TableCell>
                      {/* Same words as the export's statusLabel. */}
                      {fullyPaid ? (
                        <Badge variant="default" className="bg-green-600">پرداخت شده</Badge>
                      ) : Number(s.paidAmount) > 0 ? (
                        <Badge variant="secondary">پرداخت جزئی</Badge>
                      ) : (
                        <Badge variant="outline">پرداخت نشده</Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-1">
                        {!fullyPaid && (
                          <PaymentModal
                            orderId={s.id}
                            totalAmount={Number(s.totalAmount)}
                            paidAmount={Number(s.paidAmount)}
                            remainingAmount={Number(s.remainingAmount)}
                            accounts={accounts}
                          />
                        )}
                        {isAdmin && !fullyPaid && (
                          <Button
                            variant="ghost"
                            size="icon"
                            disabled={isPending}
                            onClick={() => handleSettledOutside(s.id, s.number, Number(s.remainingAmount))}
                            title="تسویه‌شده بیرون از سیستم (بدون ثبت پول)"
                          >
                            <CheckCheck className="h-4 w-4" />
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="icon"
                          className="text-red-600 hover:text-red-700 hover:bg-red-50"
                          disabled={isPending}
                          onClick={() => handleDelete(s.id, s.number)}
                          title="حذف فاکتور"
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
