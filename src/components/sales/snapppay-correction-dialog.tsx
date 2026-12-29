'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { correctSnappPayCharged } from '@/actions/snapppay';
import { snappPayAmountsForCharged } from '@/lib/snapppay-amounts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

const fa = (n: number) => Math.round(n).toLocaleString('fa-IR');

/**
 * Sets a Snapp Pay sale to the total Snapp Pay really charged, when the order
 * was recorded at another price (correctSnappPayCharged, src/actions/snapppay.ts).
 */
export function SnappPayCorrectionDialog({
  orderId,
  sale,
}: {
  orderId: string;
  sale: {
    baseAmount: number;
    feeAmount: number;
    vatRate: number;
    vatAmount: number;
    chargedAmount: number;
    netAmount: number;
    commissionRate: number;
    commissionVatRate: number;
  };
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [charged, setCharged] = useState('');
  const [saving, setSaving] = useState(false);

  const after = snappPayAmountsForCharged(Number(charged) || 0, { ...sale, customerPaysFee: sale.feeAmount > 0 });
  const changed = after !== null && (after.charged !== sale.chargedAmount || after.base !== sale.baseAmount);

  const save = async () => {
    setSaving(true);
    const result = await correctSnappPayCharged(orderId, Number(charged));
    setSaving(false);
    if (!result.success) {
      toast.error(result.message);
      return;
    }
    toast.success(result.message);
    setOpen(false);
    router.refresh();
  };

  const rows: Array<[string, number, number]> = after
    ? [
        ['قیمت بدون مالیات (سهم اسنپ‌پی)', sale.baseAmount, after.base],
        ['مالیات بر ارزش افزوده', sale.vatAmount, after.vat],
        ['مبلغ ثبت در اسنپ‌پی', sale.chargedAmount, after.charged],
        ['واریز اسنپ‌پی', sale.netAmount, after.net],
      ]
    : [];

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => {
          setCharged('');
          setOpen(true);
        }}
      >
        اصلاح مبلغ اسنپ‌پی
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>اصلاح مبلغ اسنپ‌پی</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="snapp-charged">مبلغ واقعی ثبت‌شده در اسنپ‌پی (تومان)</Label>
              <Input
                id="snapp-charged"
                type="number"
                min="1"
                dir="ltr"
                value={charged}
                placeholder={String(sale.chargedAmount)}
                onChange={(e) => setCharged(e.target.value)}
              />
              <p className="text-[11.5px] text-muted-foreground">
                گزارش اسنپ‌پی به ریال است؛ یک صفر کم کنید. قیمت سفارش، مالیات و کمیسیون از روی این مبلغ دوباره حساب می‌شود.
              </p>
            </div>
            {after && (
              <dl className="space-y-1 rounded-md border p-3 text-[12.5px] tabular-nums">
                {rows.map(([label, from, to]) => (
                  <div key={label} className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd>{from === to ? fa(to) : `${fa(from)} ← ${fa(to)}`}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={saving}>
              انصراف
            </Button>
            <Button type="button" onClick={save} disabled={saving || !changed}>
              {saving ? 'در حال ثبت...' : 'ثبت اصلاح'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
