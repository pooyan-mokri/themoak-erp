'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Pencil } from 'lucide-react';
import { toast } from 'sonner';
import { updateSnappPayTrackingCode } from '@/actions/snapppay';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** The Snapp Pay tracking code of an order, edited in place by who manages the money. */
export function SnappPayTrackingCode({ orderId, code, canEdit }: { orderId: string; code: string | null; canEdit: boolean }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);

  if (!editing) {
    if (!code && !canEdit) return null;
    return (
      <div className="flex items-center justify-between gap-2">
        <span className="shrink-0 text-muted-foreground">کد پیگیری:</span>
        <span className="flex min-w-0 items-center gap-1">
          <span className="break-all font-mono text-xs" dir="ltr">
            {code || '—'}
          </span>
          {canEdit && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7 shrink-0"
              aria-label="ویرایش کد پیگیری اسنپ‌پی"
              onClick={() => {
                setValue(code ?? '');
                setEditing(true);
              }}
            >
              <Pencil className="h-3.5 w-3.5" />
            </Button>
          )}
        </span>
      </div>
    );
  }

  const save = async () => {
    setSaving(true);
    const result = await updateSnappPayTrackingCode(orderId, value);
    setSaving(false);
    if (!result.success) {
      toast.error(result.message);
      return;
    }
    toast.success(result.message);
    setEditing(false);
    router.refresh();
  };

  return (
    <form
      className="space-y-1.5 py-1"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label htmlFor="snapp-code" className="text-muted-foreground">
        کد پیگیری اسنپ‌پی
      </label>
      <Input id="snapp-code" dir="ltr" maxLength={64} autoFocus value={value} onChange={(e) => setValue(e.target.value)} />
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={saving || value.trim() === (code ?? '')}>
          {saving ? 'در حال ثبت...' : 'ثبت'}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => setEditing(false)}>
          انصراف
        </Button>
      </div>
    </form>
  );
}
