'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { saveSnappPaySettings } from '@/actions/snapppay';
import { snappPayAmounts, type SnappPaySettings } from '@/lib/snapppay-amounts';
import { FieldRow, PanelActions, SettingsPanel, StatusNote } from './settings-panel';

type BankAccount = { id: string; name: string; cardNumber: string | null; sheba: string | null };

const fa = (n: number) => Math.round(n).toLocaleString('fa-IR');
const EXAMPLE = 10_000_000;

/** Snapp Pay's settings: commission, VAT, when it deposits and where (src/lib/snapppay.ts). */
export function SnappPaySettingsForm({ initial, accounts }: { initial: SnappPaySettings; accounts: BankAccount[] }) {
  const [settings, setSettings] = useState<SnappPaySettings>(initial);
  const [saving, setSaving] = useState(false);
  const number = (key: keyof SnappPaySettings) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setSettings((prev) => ({ ...prev, [key]: event.target.value === '' ? ('' as unknown as number) : Number(event.target.value) }));

  const example = snappPayAmounts(EXAMPLE, {
    vatRate: Number(settings.vatRate) || 0,
    commissionRate: Number(settings.commissionRate) || 0,
    commissionVatRate: Number(settings.commissionVatRate) || 0,
    customerPaysFee: settings.customerPaysFee,
  });

  // What Snapp Pay takes of each sale in all, VAT included: 10% + 10% of it is 11%.
  const totalRate = (
    (Number(settings.commissionRate) || 0) *
    (1 + (Number(settings.commissionVatRate) || 0) / 100)
  ).toLocaleString('fa-IR', { maximumFractionDigits: 2 });

  const save = async () => {
    setSaving(true);
    const result = await saveSnappPaySettings(settings);
    setSaving(false);
    if (result.success) toast.success(result.message);
    else toast.error(result.message);
  };

  return (
    <div className="space-y-4">
      <SettingsPanel
        title="اسنپ‌پی — فروش اقساطی حضوری"
        description="مشتری قسط‌ها را به اسنپ‌پی می‌دهد؛ اسنپ‌پی مبلغ فروش را پس از کسر کمیسیون، ماهی یک بار یکجا به حساب بانکی ما واریز می‌کند."
      >
        <FieldRow label="فعال در صندوق فروش" hint="با فعال بودن، در صفحهٔ پرداخت صندوق بخش «پرداخت با اسنپ‌پی» دیده می‌شود.">
          <div className="flex h-9 items-center">
            <Switch
              checked={settings.enabled}
              onCheckedChange={(enabled) => setSettings((prev) => ({ ...prev, enabled }))}
              aria-label="فعال بودن اسنپ‌پی"
            />
          </div>
        </FieldRow>
        <FieldRow
          label="کارمزد به عهدهٔ مشتری"
          hint="خاموش (پیش‌فرض): کمیسیون اسنپ‌پی و مالیات آن هزینهٔ فروش ماست و مشتری فقط قیمت کالا به‌علاوهٔ مالیات بر ارزش افزوده را می‌پردازد. روشن: این کارمزد هم به قیمت اضافه می‌شود."
        >
          <div className="flex h-9 items-center">
            <Switch
              checked={settings.customerPaysFee}
              onCheckedChange={(customerPaysFee) => setSettings((prev) => ({ ...prev, customerPaysFee }))}
              aria-label="کارمزد اسنپ‌پی به عهدهٔ مشتری"
            />
          </div>
        </FieldRow>
        <FieldRow label="کمیسیون اسنپ‌پی (٪)" htmlFor="snapp-commission" hint={`از کل مبلغ ثبت‌شده در اسنپ‌پی، بدون مالیاتِ خود کمیسیون. جمع کسر اسنپ‌پی با مالیات آن: ${totalRate}٪؛ این باید با کسر واقعی واریز بخواند.`}>
          <Input id="snapp-commission" type="number" min="0" max="100" step="0.01" dir="ltr" value={settings.commissionRate} onChange={number('commissionRate')} />
        </FieldRow>
        <FieldRow label="مالیات بر ارزش افزوده فروش (٪)" htmlFor="snapp-vat" hint="به قیمت کالا اضافه می‌شود؛ مشتری آن را از طریق اسنپ‌پی می‌پردازد و ما آن را به سامانهٔ مودیان می‌پردازیم. درآمد نیست.">
          <Input id="snapp-vat" type="number" min="0" max="100" step="0.01" dir="ltr" value={settings.vatRate} onChange={number('vatRate')} />
        </FieldRow>
        <FieldRow label="مالیات کمیسیون (٪)" htmlFor="snapp-commission-vat" hint="مالیاتی که اسنپ‌پی روی کمیسیون خود می‌گیرد؛ اعتبار مالیاتی ما در سامانهٔ مودیان است.">
          <Input id="snapp-commission-vat" type="number" min="0" max="100" step="0.01" dir="ltr" value={settings.commissionVatRate} onChange={number('commissionVatRate')} />
        </FieldRow>
        <FieldRow label="تعداد اقساط مشتری" htmlFor="snapp-installments" hint="فقط روی فاکتور چاپ می‌شود؛ پرداخت اقساط کار اسنپ‌پی است.">
          <Input id="snapp-installments" type="number" min="1" max="48" dir="ltr" value={settings.installments} onChange={number('installments')} />
        </FieldRow>

        <div className="my-2 border-t" />

        <FieldRow label="روز واریز در ماه بعد" htmlFor="snapp-day" hint="فروش‌های هر ماه شمسی، این روزِ ماه بعد یکجا واریز می‌شوند (اگر تعطیل باشد، روز کاری بعد).">
          <Input id="snapp-day" type="number" min="1" max="29" dir="ltr" value={settings.settlementDay} onChange={number('settlementDay')} />
        </FieldRow>
        <FieldRow label="حساب بانکی واریز">
          <Select
            value={settings.settlementAccountId ?? ''}
            onValueChange={(id) => setSettings((prev) => ({ ...prev, settlementAccountId: id || null }))}
          >
            <SelectTrigger>
              <SelectValue placeholder="انتخاب حساب (مثلاً بانک سامان)" />
            </SelectTrigger>
            <SelectContent>
              {accounts.map((account) => (
                <SelectItem key={account.id} value={account.id}>
                  {account.name}
                  {account.cardNumber ? ` — ${account.cardNumber}` : ''}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FieldRow>

        <StatusNote tone="neutral" className="mt-3">
          <p className="mb-1.5 font-medium">نمونه برای کالای {fa(EXAMPLE)} تومانی</p>
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 tabular-nums">
            <dt>قیمت کالا</dt>
            <dd>{fa(example.base)}</dd>
            {example.fee > 0 && (
              <>
                <dt>+ کارمزد اسنپ‌پی و مالیات آن (به عهدهٔ مشتری)</dt>
                <dd>{fa(example.fee)}</dd>
              </>
            )}
            <dt>+ مالیات بر ارزش افزوده {fa(Number(settings.vatRate) || 0)}٪ (سهم سامانهٔ مودیان)</dt>
            <dd>{fa(example.vat)}</dd>
            <dt className="font-medium">مبلغ فاکتور و مبلغ ثبت در اسنپ‌پی</dt>
            <dd className="font-medium">{fa(example.charged)}</dd>
            <dt>− کمیسیون اسنپ‌پی{example.fee > 0 ? '' : ' (هزینهٔ فروش ما)'}</dt>
            <dd>{fa(example.commission)}</dd>
            <dt>− مالیات کمیسیون (اعتبار مالیاتی ما)</dt>
            <dd>{fa(example.commissionVat)}</dd>
            <dt className="font-medium">واریزی اسنپ‌پی به حساب ما</dt>
            <dd className="font-medium">{fa(example.net)}</dd>
            <dt>− مالیات بر ارزش افزوده (پرداخت به سامانهٔ مودیان)</dt>
            <dd>{fa(example.vat)}</dd>
            <dt className="font-medium">می‌ماند برای فروشگاه</dt>
            <dd className="font-medium">{fa(example.net - example.vat)}</dd>
          </dl>
        </StatusNote>

        <PanelActions>
          <Button onClick={save} disabled={saving}>
            {saving ? 'در حال ذخیره...' : 'ذخیرهٔ تنظیمات'}
          </Button>
        </PanelActions>
      </SettingsPanel>
    </div>
  );
}
