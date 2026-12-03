'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { prisma } from '@/lib/prisma';
import { auth } from '@/auth';
import { checkPermission, requirePermission } from '@/lib/access';
import { logActivity } from '@/lib/activity-log';
import { MoadianError } from '@/lib/moadian/client';
import { GOODS_ID, MoadianBuildError, asciiDigits, buildCancellation, buildMoadianBody, buildMoadianInvoice } from '@/lib/moadian/invoice';
import { LIVE_STATUSES, OPEN_STATUSES, loadMoadianSource, storedPayload } from '@/lib/moadian/orders';
import { readMoadianSettings, type MoadianCertificateInfo, type MoadianSettings } from '@/lib/moadian/settings';
import {
  MOADIAN_SETTINGS_KEY,
  deleteMoadianCredentials,
  getMoadianSettings,
  moadianCertificateInfo,
  moadianClient,
  moadianReadiness,
  nextMoadianSerial,
  saveMoadianCredentials,
} from '@/lib/moadian/store';

/**
 * سامانه مودیان: its settings and signing material, and sending the invoices
 * of Snapp Pay sales (src/lib/moadian/* has the protocol and the invoice).
 */

type Result = { success: boolean; message: string };

const PAGE = '/dashboard/accounting/moadian';
const SETTINGS_PAGE = '/dashboard/settings/moadian';
const fmt = (n: number) => Math.round(n).toLocaleString('fa-IR');

async function userId() {
  return (await auth())?.user?.id;
}

function errorText(error: unknown): string {
  if (error instanceof MoadianError || error instanceof MoadianBuildError) return error.message;
  if (error instanceof Error && /[؀-ۿ]/.test(error.message)) return error.message;
  console.error('[moadian]', error);
  return 'خطای پیش‌بینی‌نشده در کار با سامانهٔ مودیان.';
}

// ---------------------------------------------------------------- settings

export async function getMoadianSettingsForm(): Promise<{ settings: MoadianSettings; certificate: MoadianCertificateInfo | null }> {
  await requirePermission('settings.manage');
  const [settings, certificate] = await Promise.all([getMoadianSettings(prisma), moadianCertificateInfo(prisma)]);
  return { settings, certificate };
}

export async function saveMoadianSettings(input: MoadianSettings): Promise<Result> {
  const denied = await checkPermission('settings.manage');
  if (denied) return denied;
  const settings = readMoadianSettings({
    ...input,
    memoryId: asciiDigits(String(input?.memoryId ?? '')),
    sellerId: asciiDigits(String(input?.sellerId ?? '')),
    branchCode: asciiDigits(String(input?.branchCode ?? '')),
    defaultGoodsId: asciiDigits(String(input?.defaultGoodsId ?? '')),
    measureUnit: asciiDigits(String(input?.measureUnit ?? '')),
  });
  if (settings.memoryId && !/^[0-9A-Z]{6}$/.test(settings.memoryId)) {
    return { success: false, message: 'شناسهٔ حافظهٔ مالیاتی باید ۶ حرف یا رقم لاتین باشد.' };
  }
  if (settings.sellerId && !/^\d{10,14}$/.test(settings.sellerId)) {
    return { success: false, message: 'شماره اقتصادی / شناسهٔ ملی فروشنده باید ۱۰ تا ۱۴ رقم باشد.' };
  }
  if (settings.branchCode && !/^\d{1,10}$/.test(settings.branchCode)) return { success: false, message: 'کد شعبه فقط رقم است.' };
  if (settings.defaultGoodsId && !GOODS_ID.test(settings.defaultGoodsId)) {
    return { success: false, message: 'شناسهٔ پیش‌فرض کالا باید ۱۳ رقم باشد.' };
  }
  if (settings.measureUnit && !/^\d{1,8}$/.test(settings.measureUnit)) return { success: false, message: 'کد واحد اندازه‌گیری فقط رقم است.' };
  if (settings.enabled) {
    const notReady = moadianReadiness(settings);
    if (notReady) return { success: false, message: notReady };
    if (!(await moadianCertificateInfo(prisma))) {
      return { success: false, message: 'برای فعال کردن، اول گواهی و کلید خصوصی را وارد کنید.' };
    }
  }
  const value = JSON.stringify(settings);
  await prisma.systemSetting.upsert({ where: { key: MOADIAN_SETTINGS_KEY }, update: { value }, create: { key: MOADIAN_SETTINGS_KEY, value } });
  await logActivity(
    await userId(),
    'UPDATE_MOADIAN_SETTINGS',
    `سامانهٔ مودیان: ${settings.enabled ? 'فعال' : 'غیرفعال'}، محیط ${settings.environment === 'PRODUCTION' ? 'عملیاتی' : 'آزمایشی'}، حافظه ${settings.memoryId || '—'}`,
  );
  revalidatePath(SETTINGS_PAGE);
  revalidatePath(PAGE);
  return { success: true, message: 'تنظیمات سامانهٔ مودیان ذخیره شد.' };
}

export async function saveMoadianCredentialsAction(input: { certificate: string; privateKey: string }): Promise<Result & { certificate?: MoadianCertificateInfo }> {
  const denied = await checkPermission('settings.manage');
  if (denied) return denied;
  const certificate = String(input?.certificate ?? '');
  const privateKey = String(input?.privateKey ?? '');
  if (!certificate.trim() || !privateKey.trim()) return { success: false, message: 'گواهی و کلید خصوصی هر دو لازم است.' };
  try {
    const info = await saveMoadianCredentials(prisma, certificate, privateKey);
    await logActivity(await userId(), 'UPDATE_MOADIAN_CREDENTIALS', `گواهی مودیان ذخیره شد (${info.serialNumber ?? info.subject})`);
    revalidatePath(SETTINGS_PAGE);
    return { success: true, message: 'گواهی و کلید خصوصی رمزشده ذخیره شد.', certificate: info };
  } catch (error) {
    return { success: false, message: errorText(error) };
  }
}

export async function deleteMoadianCredentialsAction(): Promise<Result> {
  const denied = await checkPermission('settings.manage');
  if (denied) return denied;
  await deleteMoadianCredentials(prisma);
  const settings = await getMoadianSettings(prisma);
  if (settings.enabled) {
    const value = JSON.stringify({ ...settings, enabled: false });
    await prisma.systemSetting.update({ where: { key: MOADIAN_SETTINGS_KEY }, data: { value } });
  }
  await logActivity(await userId(), 'UPDATE_MOADIAN_CREDENTIALS', 'گواهی و کلید مودیان پاک شد');
  revalidatePath(SETTINGS_PAGE);
  return { success: true, message: 'گواهی و کلید پاک شد و ارسال به مودیان غیرفعال شد.' };
}

/** Reaches the API, signs a token and reads the fiscal memory: everything short of sending an invoice. */
export async function testMoadianConnection(): Promise<Result> {
  const denied = await checkPermission('settings.manage');
  if (denied) return denied;
  const settings = await getMoadianSettings(prisma);
  if (!/^[0-9A-Z]{6}$/.test(settings.memoryId)) return { success: false, message: 'اول شناسهٔ حافظهٔ مالیاتی را ذخیره کنید.' };
  try {
    const client = await moadianClient(prisma, settings);
    await client.nonce();
    const info = await client.serverInformation();
    const fiscal = await client.fiscalInformation();
    const name = typeof fiscal.nameTrade === 'string' ? fiscal.nameTrade : '';
    return {
      success: true,
      message: `اتصال به محیط ${settings.environment === 'PRODUCTION' ? 'عملیاتی' : 'آزمایشی'} برقرار است؛ ${fmt(info.publicKeys.length)} کلید سرور${name ? `، حافظه به نام «${name}»` : ''}.`,
    };
  } catch (error) {
    return { success: false, message: errorText(error) };
  }
}

// ---------------------------------------------------------------- overview

export type MoadianInvoiceRow = {
  id: string;
  kind: string;
  status: string;
  taxId: string;
  referenceNumber: string | null;
  environment: string;
  sentAt: string | null;
  checkedAt: string | null;
  errors: Array<{ code: string; message: string }>;
  warnings: Array<{ code: string; message: string }>;
  total: number;
  vat: number;
};

export type MoadianOrderRow = {
  orderId: string;
  orderNumber: number;
  date: string;
  customerName: string | null;
  orderStatus: string;
  snappBase: number;
  /** The invoice now, in Rial, or why it cannot be built. */
  current: { total: number; vat: number } | null;
  problem: string | null;
  original: MoadianInvoiceRow | null;
  cancellation: MoadianInvoiceRow | null;
  /** What can be done: send (or resend), cancel, or nothing. */
  canSend: boolean;
  canCancel: boolean;
  /** Sent and accepted, but the order changed since (a return or a cancellation): cancel and send again. */
  outdated: boolean;
};

export type MoadianOverview = {
  settings: MoadianSettings;
  ready: string | null;
  hasCertificate: boolean;
  orders: MoadianOrderRow[];
};

function invoiceRow(row: any): MoadianInvoiceRow {
  const payload = storedPayload(row.payload);
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    taxId: row.taxId,
    referenceNumber: row.referenceNumber,
    environment: row.environment,
    sentAt: row.sentAt?.toISOString() ?? null,
    checkedAt: row.checkedAt?.toISOString() ?? null,
    errors: Array.isArray(row.errors) ? row.errors : [],
    warnings: Array.isArray(row.warnings) ? row.warnings : [],
    total: payload.header.tbill,
    vat: payload.header.tvam,
  };
}

/** The live original invoice of an order and its cancellation, if any, from its rows (newest first). */
function standing(rows: any[]) {
  const cancellations = rows.filter((r) => r.kind === 'CANCEL' && LIVE_STATUSES.includes(r.status));
  const cancelledIds = new Set(cancellations.filter((r) => r.status === 'SUCCESS').map((r) => r.cancelsId));
  const original = rows.find((r) => r.kind === 'ORIGINAL' && LIVE_STATUSES.includes(r.status) && !cancelledIds.has(r.id)) ?? null;
  const lastOriginal = original ?? rows.find((r) => r.kind === 'ORIGINAL') ?? null;
  const cancellation = lastOriginal ? cancellations.find((r) => r.cancelsId === lastOriginal.id) ?? null : null;
  return { original, lastOriginal, cancellation };
}

export async function getMoadianOverview(): Promise<MoadianOverview> {
  await requirePermission('finance.view');
  const [settings, certificate] = await Promise.all([getMoadianSettings(prisma), moadianCertificateInfo(prisma)]);
  const sales = await prisma.snappPaySale.findMany({
    orderBy: { createdAt: 'desc' },
    take: 300,
    include: {
      order: {
        select: {
          id: true,
          number: true,
          createdAt: true,
          status: true,
          customer: { select: { name: true } },
          moadianInvoices: { orderBy: { createdAt: 'desc' } },
        },
      },
    },
  });

  const orders: MoadianOrderRow[] = [];
  for (const sale of sales) {
    const order = sale.order;
    let current: MoadianOrderRow['current'] = null;
    let problem: string | null = null;
    if (order.status !== 'CANCELLED') {
      try {
        const built = buildMoadianBody(await loadMoadianSource(prisma, order.id), settings);
        current = { total: built.tbill, vat: built.tvam };
      } catch (error) {
        problem = errorText(error);
      }
    }
    const { original, lastOriginal, cancellation } = standing(order.moadianInvoices);
    const cancelBusy = cancellation && OPEN_STATUSES.includes(cancellation.status);
    const accepted = original?.status === 'SUCCESS';
    const changed = accepted && (!current || storedPayload(original.payload).header.tbill !== current.total);
    orders.push({
      orderId: order.id,
      orderNumber: order.number,
      date: order.createdAt.toISOString(),
      customerName: order.customer?.name ?? null,
      orderStatus: order.status,
      snappBase: Number(sale.baseAmount),
      current,
      problem,
      original: lastOriginal ? invoiceRow(lastOriginal) : null,
      cancellation: cancellation ? invoiceRow(cancellation) : null,
      canSend: !cancelBusy && current !== null && (!original || ['PENDING', 'SEND_ERROR'].includes(original.status)),
      canCancel: !cancelBusy && accepted,
      outdated: Boolean(changed),
    });
  }
  return { settings, ready: moadianReadiness(settings), hasCertificate: Boolean(certificate), orders };
}

// ---------------------------------------------------------------- sending

async function submitRows(rowIds: string[], settings: MoadianSettings) {
  const rows = await prisma.moadianInvoice.findMany({ where: { id: { in: rowIds } } });
  if (!rows.length) return { sent: 0, error: null as string | null };
  try {
    const client = await moadianClient(prisma, settings);
    const results = await client.submit(rows.map((row: any) => ({ uid: row.uid, invoice: row.payload })));
    const now = new Date();
    for (const result of results) {
      await prisma.moadianInvoice.update({
        where: { uid: result.uid },
        data: { status: 'IN_PROGRESS', referenceNumber: result.referenceNumber, sentAt: now, errors: [] },
      });
    }
    return { sent: results.length, error: null };
  } catch (error) {
    const message = errorText(error);
    const errors = error instanceof MoadianError && error.errors.length ? error.errors : [{ code: '', message }];
    await prisma.moadianInvoice.updateMany({ where: { id: { in: rowIds } }, data: { status: 'SEND_ERROR', errors } });
    return { sent: 0, error: message };
  }
}

/** Builds (or takes the unsent invoice of) each order and sends them in one batch. */
export async function sendMoadianInvoices(orderIds: string[]): Promise<Result> {
  const denied = await checkPermission('finance.manage');
  if (denied) return denied;
  const settings = await getMoadianSettings(prisma);
  const notReady = moadianReadiness(settings);
  if (notReady) return { success: false, message: notReady };
  const ids = [...new Set((Array.isArray(orderIds) ? orderIds : []).filter((id) => typeof id === 'string'))].slice(0, 100);
  if (!ids.length) return { success: false, message: 'سفارشی انتخاب نشده است.' };
  const createdBy = await userId();

  const rowIds: string[] = [];
  const problems: string[] = [];
  for (const orderId of ids) {
    try {
      const rowId = await prisma.$transaction(async (tx: any) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'moadian-order:' + orderId}))`;
        const rows = await tx.moadianInvoice.findMany({ where: { orderId }, orderBy: { createdAt: 'desc' } });
        const { original, cancellation } = standing(rows);
        if (cancellation && OPEN_STATUSES.includes(cancellation.status)) throw new MoadianBuildError('ابطال این سفارش هنوز در جریان است.');
        if (original && ['IN_PROGRESS', 'SUCCESS'].includes(original.status)) throw new MoadianBuildError('صورتحساب این سفارش قبلاً ارسال شده است.');
        // Not acknowledged: the same invoice (same tax id and uid) goes again.
        if (original) {
          if (original.environment !== settings.environment || original.memoryId !== settings.memoryId) {
            throw new MoadianBuildError('صورتحساب ارسال‌نشدهٔ این سفارش برای محیط یا حافظهٔ دیگری ساخته شده است.');
          }
          return original.id;
        }
        const source = await loadMoadianSource(tx, orderId);
        const serial = await nextMoadianSerial(tx, settings.memoryId);
        const payload = buildMoadianInvoice(source, { ...settings, sellerId: settings.sellerId }, serial);
        const created = await tx.moadianInvoice.create({
          data: {
            orderId,
            kind: 'ORIGINAL',
            environment: settings.environment,
            memoryId: settings.memoryId,
            serial,
            taxId: payload.header.taxid,
            uid: randomUUID(),
            payload: payload as any,
            createdById: createdBy,
          },
        });
        return created.id;
      });
      rowIds.push(rowId);
    } catch (error) {
      const order = await prisma.order.findUnique({ where: { id: orderId }, select: { number: true } });
      problems.push(`سفارش ${order ? fmt(order.number) : '؟'}: ${errorText(error)}`);
    }
  }

  const { sent, error } = await submitRows(rowIds, settings);
  if (sent) await logActivity(createdBy, 'MOADIAN_SEND', `${fmt(sent)} صورتحساب به سامانهٔ مودیان ارسال شد`);
  revalidatePath(PAGE);
  const parts: string[] = [];
  if (sent) parts.push(`${fmt(sent)} صورتحساب ارسال شد؛ نتیجه را چند ثانیه بعد با «بررسی وضعیت» ببینید.`);
  if (error) parts.push(`ارسال انجام نشد: ${error}`);
  parts.push(...problems);
  return { success: sent > 0 && !error && !problems.length, message: parts.join('\n') };
}

/** Asks the organization what became of the invoices still being processed. */
export async function refreshMoadianStatus(): Promise<Result> {
  const denied = await checkPermission('finance.manage');
  if (denied) return denied;
  const settings = await getMoadianSettings(prisma);
  if (!/^[0-9A-Z]{6}$/.test(settings.memoryId)) return { success: false, message: 'شناسهٔ حافظهٔ مالیاتی تنظیم نشده است.' };
  const rows = await prisma.moadianInvoice.findMany({
    where: { status: 'IN_PROGRESS', environment: settings.environment, memoryId: settings.memoryId },
    select: { id: true, uid: true },
    take: 500,
  });
  if (!rows.length) return { success: true, message: 'صورتحسابی در انتظار نتیجه نیست.' };
  const counts: Record<string, number> = {};
  try {
    const client = await moadianClient(prisma, settings);
    for (let i = 0; i < rows.length; i += 50) {
      const chunk = rows.slice(i, i + 50);
      const results = await client.inquiryByUid(chunk.map((r: any) => r.uid));
      const now = new Date();
      for (const result of results) {
        if (!result.uid || !result.status) continue;
        const status = ['SUCCESS', 'FAILED', 'NOT_FOUND', 'IN_PROGRESS'].includes(result.status) ? result.status : 'IN_PROGRESS';
        await prisma.moadianInvoice.updateMany({
          where: { uid: result.uid, status: 'IN_PROGRESS' },
          data: {
            status,
            referenceNumber: result.referenceNumber ?? undefined,
            errors: result.errors,
            warnings: result.warnings,
            checkedAt: now,
          },
        });
        counts[status] = (counts[status] ?? 0) + 1;
      }
    }
  } catch (error) {
    return { success: false, message: errorText(error) };
  }
  revalidatePath(PAGE);
  const labels: Record<string, string> = { SUCCESS: 'تأیید', FAILED: 'رد', NOT_FOUND: 'یافت نشد', IN_PROGRESS: 'هنوز در حال بررسی' };
  const summary = Object.entries(counts).map(([status, n]) => `${labels[status] ?? status}: ${fmt(n)}`).join('، ');
  return { success: true, message: summary ? `وضعیت به‌روز شد — ${summary}` : 'پاسخی برای این صورتحساب‌ها نیامد.' };
}

/** Sends the cancellation (ابطال) of an accepted invoice: for a cancelled order, or one changed by a return. */
export async function cancelMoadianInvoice(invoiceId: string): Promise<Result> {
  const denied = await checkPermission('finance.manage');
  if (denied) return denied;
  const settings = await getMoadianSettings(prisma);
  const notReady = moadianReadiness(settings);
  if (notReady) return { success: false, message: notReady };
  let rowId: string;
  try {
    rowId = await prisma.$transaction(async (tx: any) => {
      const original = await tx.moadianInvoice.findUnique({ where: { id: String(invoiceId) } });
      if (!original || original.kind !== 'ORIGINAL') throw new MoadianBuildError('صورتحساب پیدا نشد.');
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'moadian-order:' + original.orderId}))`;
      if (original.status !== 'SUCCESS') throw new MoadianBuildError('فقط صورتحساب تأییدشده ابطال می‌شود.');
      if (original.environment !== settings.environment || original.memoryId !== settings.memoryId) {
        throw new MoadianBuildError('این صورتحساب در محیط یا حافظهٔ دیگری ثبت شده است.');
      }
      const existing = await tx.moadianInvoice.findFirst({ where: { cancelsId: original.id, status: { in: LIVE_STATUSES } } });
      if (existing) {
        if (existing.status === 'SUCCESS') throw new MoadianBuildError('این صورتحساب قبلاً ابطال شده است.');
        if (existing.status === 'IN_PROGRESS') throw new MoadianBuildError('ابطال این صورتحساب در جریان است.');
        return existing.id;
      }
      const serial = await nextMoadianSerial(tx, settings.memoryId);
      const payload = buildCancellation(storedPayload(original.payload), settings.memoryId, serial);
      const created = await tx.moadianInvoice.create({
        data: {
          orderId: original.orderId,
          kind: 'CANCEL',
          environment: settings.environment,
          memoryId: settings.memoryId,
          serial,
          taxId: payload.header.taxid,
          uid: randomUUID(),
          cancelsId: original.id,
          payload: payload as any,
          createdById: await userId(),
        },
      });
      return created.id;
    });
  } catch (error) {
    return { success: false, message: errorText(error) };
  }
  const { sent, error } = await submitRows([rowId], settings);
  if (sent) await logActivity(await userId(), 'MOADIAN_CANCEL', 'ابطال صورتحساب به سامانهٔ مودیان ارسال شد');
  revalidatePath(PAGE);
  if (error) return { success: false, message: `ارسال ابطال انجام نشد: ${error}` };
  return { success: true, message: 'ابطال ارسال شد؛ نتیجه را با «بررسی وضعیت» ببینید.' };
}
