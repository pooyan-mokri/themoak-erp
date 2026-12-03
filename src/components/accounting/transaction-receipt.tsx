'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { FileText, FileX, Image as ImageIcon, Loader2, Paperclip, RefreshCw, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { attachReceipt, removeReceipt } from '@/actions/receipts';
import { deleteReceipt } from '@/actions/upload';
import { isPdfReceipt, receiptViewUrl } from '@/lib/receipt-ref';
import { uploadReceiptFile } from '@/components/accounting/upload-receipt-file';

interface TransactionReceiptProps {
  transactionId: string;
  receiptUrl?: string | null;
  /** May attach a receipt to this row (src/lib/receipt-ref.ts mayAttachReceipt). */
  canAttach: boolean;
  /** May replace the receipt it has: admins only. */
  canReplace: boolean;
  /** Attaches the uploaded file somewhere else than the one row (a currency exchange's two legs). */
  attach?: (ref: string) => Promise<{ success: boolean; message: string }>;
  /** Takes the receipt off, when `attach` is given. */
  remove?: () => Promise<{ success: boolean; message: string }>;
}

/** A recorded money row's receipt: open it, or attach one afterwards. */
export function TransactionReceipt({ transactionId, receiptUrl, canAttach, canReplace, attach, remove: detach }: TransactionReceiptProps) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const canUpload = receiptUrl ? canReplace : canAttach;
  const viewUrl = receiptUrl ? receiptViewUrl(receiptUrl) : null;

  const remove = async () => {
    if (!window.confirm('رسید این تراکنش حذف شود؟ فایل هم از سرور پاک می‌شود.')) return;
    setBusy(true);
    const result = detach ? await detach() : await removeReceipt(transactionId);
    setBusy(false);
    if (result.success) {
      toast.success(result.message);
      router.refresh();
    } else {
      toast.error(result.message);
    }
  };

  const choose = () => {
    if (receiptUrl && !window.confirm('رسید فعلی این تراکنش با فایل تازه عوض شود؟')) return;
    input.current?.click();
  };

  const upload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    const uploaded = await uploadReceiptFile(file);
    if ('error' in uploaded) {
      setBusy(false);
      toast.error(uploaded.error);
      return;
    }
    const result = attach ? await attach(uploaded.ref) : await attachReceipt(transactionId, uploaded.ref);
    setBusy(false);
    if (result.success) {
      toast.success(result.message);
      router.refresh();
    } else {
      toast.error(result.message);
      deleteReceipt(uploaded.ref).catch(() => {});
    }
  };

  return (
    <span className="inline-flex items-center gap-1">
      {receiptUrl &&
        (viewUrl ? (
          <a
            href={viewUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-secondary hover:text-foreground"
            title="مشاهده رسید"
          >
            {isPdfReceipt(receiptUrl) ? (
              <FileText className="h-4 w-4" />
            ) : (
              <ImageIcon className="h-4 w-4" />
            )}
          </a>
        ) : (
          <span className="inline-flex h-8 w-8 items-center justify-center" title="این پیوست فایل رسید معتبری نیست">
            <FileX className="h-4 w-4 text-muted-foreground" />
          </span>
        ))}
      {canUpload && (
        <>
          <input ref={input} type="file" className="hidden" accept="image/*,application/pdf" onChange={upload} />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={choose}
            disabled={busy}
            title={receiptUrl ? 'تعویض رسید' : 'آپلود رسید'}
          >
            {busy ? (
              <Loader2 className="h-4 w-4 text-muted-foreground" />
            ) : receiptUrl ? (
              <RefreshCw className="h-4 w-4 text-muted-foreground" />
            ) : (
              <Paperclip className="h-4 w-4" />
            )}
          </Button>
        </>
      )}
      {receiptUrl && canReplace && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          onClick={remove}
          disabled={busy}
          title="حذف رسید"
        >
          <X className="h-4 w-4 text-muted-foreground" />
        </Button>
      )}
      {!receiptUrl && !canUpload && <span className="text-muted-foreground text-xs">-</span>}
    </span>
  );
}
