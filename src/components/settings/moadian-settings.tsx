'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import {
  deleteMoadianCredentialsAction,
  saveMoadianCredentialsAction,
  saveMoadianSettings,
  testMoadianConnection,
} from '@/actions/moadian';
import type { MoadianCertificateInfo, MoadianSettings } from '@/lib/moadian/settings';
import { FieldRow, PanelActions, SettingsPanel, StatusNote } from './settings-panel';

const faDate = (iso: string) => new Date(iso).toLocaleDateString('fa-IR');

/** سامانه مودیان: the fiscal memory, the seller, and the signing certificate (src/lib/moadian/*). */
export function MoadianSettingsForm({ initial, certificate: initialCertificate }: { initial: MoadianSettings; certificate: MoadianCertificateInfo | null }) {
  const [settings, setSettings] = useState<MoadianSettings>(initial);
  const [certificate, setCertificate] = useState(initialCertificate);
  const [certText, setCertText] = useState('');
  const [keyText, setKeyText] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);

  const field = (key: keyof MoadianSettings) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setSettings((prev) => ({ ...prev, [key]: event.target.value }));

  const run = async <T extends { success: boolean; message: string }>(name: string, action: () => Promise<T>) => {
    setBusy(name);
    try {
      const result = await action();
      if (result.success) toast.success(result.message);
      else toast.error(result.message);
      return result;
    } finally {
      setBusy(null);
    }
  };

  const readFile = (set: (text: string) => void) => async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) set(await file.text());
    event.target.value = '';
  };

  const expired = certificate ? new Date(certificate.validTo).getTime() < Date.now() : false;

  return (
    <div className="space-y-4">
      <SettingsPanel
        title="سامانهٔ مودیان — صورتحساب الکترونیکی"
        description="فاکتور فروش‌های اسنپ‌پی از صفحهٔ «صورتحساب‌های مودیان» در حسابداری به سازمان امور مالیاتی فرستاده می‌شود. اول در محیط آزمایشی امتحان کنید."
      >
        <FieldRow label="ارسال به مودیان فعال" hint="تا فعال نباشد، هیچ صورتحسابی فرستاده نمی‌شود.">
          <div className="flex h-9 items-center">
            <Switch
              checked={settings.enabled}
              onCheckedChange={(enabled) => setSettings((prev) => ({ ...prev, enabled }))}
              aria-label="فعال بودن سامانهٔ مودیان"
            />
          </div>
        </FieldRow>
        <FieldRow label="محیط" hint="آزمایشی: sandboxrc.tax.gov.ir — عملیاتی: tp.tax.gov.ir (صورتحساب واقعی).">
          <Select
            value={settings.environment}
            onValueChange={(environment) => setSettings((prev) => ({ ...prev, environment: environment as MoadianSettings['environment'] }))}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="SANDBOX">آزمایشی (sandbox)</SelectItem>
              <SelectItem value="PRODUCTION">عملیاتی (واقعی)</SelectItem>
            </SelectContent>
          </Select>
        </FieldRow>
        <FieldRow label="شناسهٔ یکتای حافظهٔ مالیاتی" htmlFor="moadian-memory" hint="۶ کاراکتر، از کارپوشهٔ سامانهٔ مودیان (مثلاً A1B2C3).">
          <Input id="moadian-memory" dir="ltr" maxLength={6} value={settings.memoryId} onChange={field('memoryId')} />
        </FieldRow>
        <FieldRow label="شماره اقتصادی / شناسهٔ ملی فروشنده" htmlFor="moadian-seller" hint="همان شناسه‌ای که در گواهی امضا آمده است.">
          <Input id="moadian-seller" dir="ltr" inputMode="numeric" value={settings.sellerId} onChange={field('sellerId')} />
        </FieldRow>
        <FieldRow label="کد شعبه (اختیاری)" htmlFor="moadian-branch">
          <Input id="moadian-branch" dir="ltr" inputMode="numeric" value={settings.branchCode} onChange={field('branchCode')} />
        </FieldRow>
        <FieldRow
          label="شناسهٔ پیش‌فرض کالا"
          htmlFor="moadian-goods"
          hint="۱۳ رقم؛ برای کالاهایی که شناسهٔ مالیاتی خودشان را ندارند. شناسهٔ هر کالا در صفحهٔ ویرایش کالا وارد می‌شود."
        >
          <Input id="moadian-goods" dir="ltr" inputMode="numeric" maxLength={13} value={settings.defaultGoodsId} onChange={field('defaultGoodsId')} />
        </FieldRow>
        <FieldRow label="کد واحد اندازه‌گیری (اختیاری)" htmlFor="moadian-unit" hint="کد واحد «عدد» از جدول واحدهای سامانهٔ مودیان؛ خالی بماند اگر لازم نیست.">
          <Input id="moadian-unit" dir="ltr" inputMode="numeric" value={settings.measureUnit} onChange={field('measureUnit')} />
        </FieldRow>
        {settings.environment === 'PRODUCTION' && (
          <StatusNote tone="warning" className="mt-3">
            محیط عملیاتی: هر صورتحسابی که فرستاده شود صورتحساب واقعی شماست و فقط با ابطال برمی‌گردد.
          </StatusNote>
        )}
        <PanelActions>
          <Button onClick={() => run('save', () => saveMoadianSettings(settings))} disabled={busy !== null}>
            {busy === 'save' ? 'در حال ذخیره...' : 'ذخیرهٔ تنظیمات'}
          </Button>
          <Button
            variant="outline"
            disabled={busy !== null || !certificate}
            onClick={async () => setTestResult(await run('test', () => testMoadianConnection()))}
          >
            {busy === 'test' ? 'در حال آزمایش...' : 'آزمایش اتصال'}
          </Button>
        </PanelActions>
        {testResult && (
          <StatusNote tone={testResult.success ? 'success' : 'danger'} className="mt-3">
            {testResult.message}
          </StatusNote>
        )}
      </SettingsPanel>

      <SettingsPanel
        title="گواهی امضا و کلید خصوصی"
        description="گواهی را از مرکز صدور گواهی (مثلاً مرکز میانی) بگیرید و کلید عمومی آن را در کارپوشهٔ مودیان ثبت کنید. کلید خصوصی رمزشده ذخیره می‌شود و دیگر نمایش داده نمی‌شود."
      >
        {certificate ? (
          <StatusNote tone={expired ? 'danger' : 'success'} className="mb-3">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <dt>صادرشده برای</dt>
              <dd dir="ltr" className="break-all text-start">{certificate.serialNumber ?? certificate.subject}</dd>
              <dt>اعتبار</dt>
              <dd>
                {faDate(certificate.validFrom)} تا {faDate(certificate.validTo)}
                {expired ? ' — منقضی شده' : ''}
              </dd>
              <dt>ذخیره</dt>
              <dd>{faDate(certificate.savedAt)}</dd>
            </dl>
          </StatusNote>
        ) : (
          <StatusNote tone="neutral" className="mb-3">
            گواهی‌ای ذخیره نشده است.
          </StatusNote>
        )}
        <FieldRow label="گواهی (.crt / .pem)" htmlFor="moadian-cert">
          <div className="space-y-2">
            <Input type="file" accept=".crt,.pem,.cer,.txt" onChange={readFile(setCertText)} />
            <Textarea
              id="moadian-cert"
              dir="ltr"
              rows={4}
              placeholder="-----BEGIN CERTIFICATE-----"
              value={certText}
              onChange={(event) => setCertText(event.target.value)}
              className="font-mono text-[11px]"
            />
          </div>
        </FieldRow>
        <FieldRow label="کلید خصوصی (.pem / .key)" htmlFor="moadian-key" hint="فقط روی سرور و رمزشده نگه داشته می‌شود؛ آن را در چت یا جای دیگری نفرستید.">
          <div className="space-y-2">
            <Input type="file" accept=".pem,.key,.txt" onChange={readFile(setKeyText)} />
            <Textarea
              id="moadian-key"
              dir="ltr"
              rows={4}
              placeholder="-----BEGIN PRIVATE KEY-----"
              value={keyText}
              onChange={(event) => setKeyText(event.target.value)}
              className="font-mono text-[11px]"
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        </FieldRow>
        <PanelActions>
          <Button
            disabled={busy !== null || !certText.trim() || !keyText.trim()}
            onClick={async () => {
              const result = await run('cert', () => saveMoadianCredentialsAction({ certificate: certText, privateKey: keyText }));
              if (result.success && result.certificate) {
                setCertificate(result.certificate);
                setCertText('');
                setKeyText('');
              }
            }}
          >
            {busy === 'cert' ? 'در حال بررسی...' : 'ذخیرهٔ گواهی و کلید'}
          </Button>
          {certificate && (
            <Button
              variant="outline"
              disabled={busy !== null}
              onClick={async () => {
                if (!window.confirm('گواهی و کلید پاک شود؟ ارسال به مودیان غیرفعال می‌شود.')) return;
                const result = await run('delete', () => deleteMoadianCredentialsAction());
                if (result.success) {
                  setCertificate(null);
                  setSettings((prev) => ({ ...prev, enabled: false }));
                }
              }}
            >
              پاک کردن گواهی
            </Button>
          )}
        </PanelActions>
      </SettingsPanel>
    </div>
  );
}
