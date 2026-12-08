'use client';

import { useEffect, useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';
import { toast } from 'sonner';
import { createSalaryAdvance } from '@/actions/salary-advance';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { JalaliDatePicker } from '@/components/ui/jalali-date-picker';
import { RequestIdField, useRequestId } from '@/components/ui/request-id';
import { ReceiptUpload } from '@/components/accounting/receipt-upload';
import { accountLabel } from '@/lib/account-label';
import { localDateString } from '@/lib/date-utils';
import { toLatinDigits } from '@/lib/digits';
import { cn } from '@/lib/utils';
import { MONTH_NAMES, currentPeriod } from './payroll-periods';

const initialState = { message: '', errors: {}, success: false };

interface SalaryAdvanceFormProps {
  employees: Array<{ id: string; name: string; salary: number }>;
  accounts: Array<{ id: string; name: string; currency: string; cardNumber?: string | null }>;
  /** What each employee already has in advances, by period key «year-month». */
  advancedByPeriod: Record<string, Record<string, number>>;
  onSuccess?: () => void;
}

const fa = (n: number) => Math.round(n).toLocaleString('fa-IR');

/** A new salary advance: employee, the payslip month it comes off, amount, the paying account and the day. */
export function SalaryAdvanceForm({ employees, accounts, advancedByPeriod, onSuccess }: SalaryAdvanceFormProps) {
  const [state, dispatch] = useFormState(createSalaryAdvance, initialState);
  // One id per submission, so a retry or a double click books once (src/lib/request-id.ts).
  const [requestId, renewRequestId] = useRequestId();
  const { year, month } = currentPeriod();
  const [employeeId, setEmployeeId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [periodMonth, setPeriodMonth] = useState(String(month));
  const [periodYear, setPeriodYear] = useState(String(year));
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState('');
  const [receiptUrl, setReceiptUrl] = useState('');
  const [receiptType, setReceiptType] = useState('');

  useEffect(() => {
    if (!state.message) return;
    if (state.success) {
      renewRequestId();
      toast.success(state.message);
      setAmount('');
      setDate('');
      setReceiptUrl('');
      setReceiptType('');
      onSuccess?.();
    } else {
      toast.error(state.message);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  const errors = state.errors as Record<string, string[] | undefined> | undefined;
  const FieldError = ({ name }: { name: string }) =>
    errors?.[name] ? <p className="text-[12.5px] text-danger">{errors[name]?.[0]}</p> : null;

  const employee = employees.find((e) => e.id === employeeId);
  const already = employee ? advancedByPeriod[employee.id]?.[`${toLatinDigits(periodYear)}-${periodMonth}`] ?? 0 : 0;
  const total = already + (Number(toLatinDigits(amount)) || 0);
  const overSalary = !!employee && employee.salary > 0 && total > employee.salary;

  return (
    <form action={dispatch} className="space-y-4">
      <RequestIdField value={requestId} />
      <input type="hidden" name="receiptUrl" value={receiptUrl} />
      <div className="space-y-1.5">
        <Label htmlFor="advance-employee">کارمند *</Label>
        <Select name="employeeId" required value={employeeId} onValueChange={setEmployeeId}>
          <SelectTrigger id="advance-employee">
            <SelectValue placeholder="انتخاب کارمند" />
          </SelectTrigger>
          <SelectContent>
            {employees.map((e) => (
              <SelectItem key={e.id} value={e.id}>
                {e.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <FieldError name="employeeId" />
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="advance-month">کسر از حقوق ماه *</Label>
          <Select name="periodMonth" required value={periodMonth} onValueChange={setPeriodMonth}>
            <SelectTrigger id="advance-month">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MONTH_NAMES.map((name, i) => (
                <SelectItem key={name} value={String(i + 1)}>
                  {(i + 1).toLocaleString('fa-IR')} · {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FieldError name="periodMonth" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="advance-year">سال *</Label>
          <Input
            id="advance-year"
            name="periodYear"
            type="number"
            min="1400"
            required
            className="tabular-nums"
            value={periodYear}
            onChange={(e) => setPeriodYear(e.target.value)}
          />
          <FieldError name="periodYear" />
        </div>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="advance-amount">مبلغ مساعده (تومان) *</Label>
        <Input
          id="advance-amount"
          name="amount"
          type="number"
          min="0"
          placeholder="0"
          required
          className="tabular-nums"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
        <FieldError name="amount" />
        {employee && (
          <p className={cn('text-xs', overSalary ? 'text-warning' : 'text-muted-foreground')}>
            حقوق پایه: {fa(employee.salary)} تومان
            {already > 0 && ` · مساعده‌های قبلی این ماه: ${fa(already)} تومان`}
            {overSalary && ' · جمع مساعده‌ها از حقوق پایه بیشتر می‌شود؛ آنچه در فیش جا نشود از فیش بعدی کسر می‌شود.'}
          </p>
        )}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="advance-account">پرداخت از حساب *</Label>
        <Select name="accountId" required value={accountId} onValueChange={setAccountId}>
          <SelectTrigger id="advance-account">
            <SelectValue placeholder="از کدام حساب پرداخت شود؟" />
          </SelectTrigger>
          <SelectContent>
            {accounts.map((account) => (
              <SelectItem key={account.id} value={account.id}>
                {accountLabel(account)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <FieldError name="accountId" />
      </div>

      <div className="space-y-1.5">
        <JalaliDatePicker
          name="date"
          label="تاریخ پرداخت"
          placeholder="امروز"
          defaultValue={date ? new Date(date) : undefined}
          onChange={(selected) => setDate(selected ? localDateString(selected) : '')}
        />
        <input type="hidden" name="date" value={date} />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="advance-description">توضیحات</Label>
        <Textarea id="advance-description" name="description" rows={2} placeholder="توضیحات (اختیاری)..." />
      </div>

      <div className="space-y-1.5">
        <Label>سند / رسید (اختیاری)</Label>
        <ReceiptUpload
          onUploadComplete={(url, type) => {
            setReceiptUrl(url);
            setReceiptType(type);
          }}
          onRemove={() => {
            setReceiptUrl('');
            setReceiptType('');
          }}
          currentUrl={receiptUrl}
          currentType={receiptType}
        />
        <p className="text-xs text-muted-foreground">درخواست امضاشده، رسید واریز یا هر سند دیگر؛ عکس یا PDF.</p>
      </div>

      <p className="rounded-md bg-secondary px-3 py-2 text-xs text-muted-foreground">
        مبلغ همین حالا از حساب پرداخت می‌شود و هنگام ثبت فیش حقوقی ماه انتخاب‌شده، خودکار از حقوق خالص کسر می‌شود. اگر فیش آن ماه قبلاً
        ثبت شده باشد، همین حالا از آن کسر می‌شود.
      </p>

      <div className="flex justify-end">
        <SubmitButton />
      </div>
    </form>
  );
}

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending}>
      {pending ? 'در حال ثبت...' : 'ثبت مساعده'}
    </Button>
  );
}
