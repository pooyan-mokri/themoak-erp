'use server';

import { PrismaClient, Prisma } from '@prisma/client';
import { TransactionType, Currency, ActionResult, ActionState } from '@/lib/types';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { prisma } from '@/lib/prisma';
import { restoreOrderItemStock } from '@/lib/restore-warehouse';
import { WEBSITE_ORDER_LOCKED } from '@/lib/site-sale-data';
import { kickSiteHook } from '@/lib/site-hook';
import { checkPermission, getCurrentRole, hasPermission, requirePermission } from '@/lib/access';
import { balanceEffect, inAccountCurrency } from '@/lib/balance-reconciliation';
import { bankCheckLock } from '@/lib/bank-check-lock';
import { DUPLICATE_REQUEST_MESSAGE, isDuplicateRequest, readRequestId } from '@/lib/request-id';
import { INVALID_RECEIPT_MESSAGE, readReceiptRef } from '@/lib/receipt-ref';
import { effectiveQuantity } from '@/lib/return-math';
import { logActivity } from '@/lib/activity-log';
import { assertNoOpenAudit } from '@/lib/audit-stock-lock';
import { holdsStock } from '@/lib/stock-levels';
import { COGS_ACCOUNT_NAME, COMMISSION_ACCOUNT_NAME, ensureExpenseAccount } from '@/lib/expense-accounts';
import {
  CONSIGNMENT_ORDER,
  NOT_CONSIGNMENT_MESSAGE,
  consignmentSplit,
  isConsignmentOrder,
  settlementAmounts,
} from '@/lib/consignment-amounts';
import { auth } from '@/auth';
import {
  CHANNELS_FIELD,
  DEFAULT_CHANNEL_NAME,
  defaultChannelOf,
  readChannels,
  type ChannelInput,
} from '@/lib/consignment-channels';
import { entryDateProblem, readEntryDate } from '@/lib/entry-date';

// const prisma = new PrismaClient();

/**
 * Write the partner's channels as the form sent them. A channel the form
 * dropped is deleted only while no order was sold through it; one that carries
 * orders is deactivated instead, so those orders keep their rate and name.
 */
async function writeChannels(tx: any, customerId: string, channels: ChannelInput[]) {
  const existing = await tx.consignmentChannel.findMany({ where: { customerId } });
  const kept = new Set<string>();
  for (const channel of channels) {
    const match =
      (channel.id && existing.find((row: any) => row.id === channel.id)) ||
      existing.find((row: any) => row.name === channel.name);
    const data = {
      name: channel.name,
      commissionRate: new Prisma.Decimal(channel.commissionRate),
      isDefault: channel.isDefault,
      isActive: channel.isActive,
      sortOrder: channel.sortOrder,
    };
    const row = match
      ? await tx.consignmentChannel.update({ where: { id: match.id }, data })
      : await tx.consignmentChannel.create({ data: { customerId, ...data } });
    kept.add(row.id);
  }
  for (const row of existing.filter((channel: any) => !kept.has(channel.id))) {
    const sold = await tx.order.count({ where: { consignmentChannelId: row.id } });
    if (sold > 0) {
      await tx.consignmentChannel.update({ where: { id: row.id }, data: { isActive: false, isDefault: false } });
    } else {
      await tx.consignmentChannel.delete({ where: { id: row.id } });
    }
  }
  // Customer.commissionRate is no longer the source of truth; it mirrors the
  // default channel so anything still reading it sees the same number.
  const fallback = channels.find((channel) => channel.isDefault) ?? channels[0];
  await tx.customer.update({
    where: { id: customerId },
    data: { commissionRate: new Prisma.Decimal(fallback?.commissionRate ?? 0) },
  });
}

const DUPLICATE_CHANNEL_MESSAGE = 'نام کانال‌های فروش نباید تکراری باشد.';

/**
 * The channel an order was sold through: the live one, else the name snapshotted
 * on its commission, else «پیش‌فرض» for an order booked before channels existed.
 */
function channelNameOf(order: any): string {
  return order.consignmentChannel?.name ?? order.commissions?.[0]?.channelName ?? DEFAULT_CHANNEL_NAME;
}

/** A partner's channels as a client component reads them: no Decimals. */
function plainChannels(channels: any[] | undefined) {
  return (channels ?? []).map((channel: any) => ({
    id: channel.id as string,
    name: channel.name as string,
    commissionRate: Number(channel.commissionRate),
    isDefault: channel.isDefault as boolean,
    isActive: channel.isActive as boolean,
    sortOrder: channel.sortOrder as number,
  }));
}

// --- Schemas ---

const PartnerSchema = z.object({
  name: z.string().min(1, 'نام همکار الزامی است'),
  phone: z.string().optional(),
  address: z.string().optional(),
  commissionRate: z.coerce.number().min(0).max(100).optional(),
});

const TransferSchema = z.object({
  sourceWarehouseId: z.string().min(1, 'انبار مبدا الزامی است'),
  targetWarehouseId: z.string().min(1, 'انبار مقصد الزامی است'),
  productId: z.string().min(1, 'محصول الزامی است'),
  quantity: z.coerce.number().int().min(1, 'تعداد باید بیشتر از صفر باشد'),
});

const BatchSettlementItemSchema = z.object({
  productId: z.string().min(1),
  quantity: z.coerce.number().int().min(1),
  // Whatever the partner reports it sold for: a discount, a bundle price, anything.
  unitPrice: z.coerce.number().min(0),
  /** The partner's sale channel; missing means their default one. */
  channelId: z.string().min(1).optional(),
});

const BatchSettlementSchema = z.object({
  partnerWarehouseId: z.string().min(1, 'انبار همکار الزامی است'),
  saleDate: z.string().min(1, 'تاریخ فروش الزامی است'),
  items: z.array(BatchSettlementItemSchema).min(1, 'حداقل یک آیتم باید وارد شود'),
});

// --- Actions ---

export async function createConsignmentPartner(prevState: ActionState, formData: FormData): Promise<ActionResult> {
  const denied = await checkPermission('sales.manage');
  if (denied) return denied;
  const validatedFields = PartnerSchema.safeParse({
    name: formData.get('name'),
    phone: formData.get('phone') || undefined,
    address: formData.get('address') || undefined,
    commissionRate: formData.get('commissionRate') || undefined,
  });

  if (!validatedFields.success) {
    return {
      errors: validatedFields.error.flatten().fieldErrors,
      message: 'لطفا فیلدهای الزامی را پر کنید.',
    };
  }

  const { name, phone, address, commissionRate } = validatedFields.data;
  const read = readChannels(formData.get(CHANNELS_FIELD));
  if ('error' in read) return { message: read.error };
  // A form that sends no channels (an older screen, a script) still gets one.
  const channels: ChannelInput[] = read.channels.length
    ? read.channels
    : [{ name: DEFAULT_CHANNEL_NAME, commissionRate: commissionRate ?? 0, isDefault: true, isActive: true, sortOrder: 0 }];

  try {
    await prisma.$transaction(async (tx: any) => {
      // 1. Create Customer
      const customer = await tx.customer.create({
        data: {
          name,
          phone,
          address,
        },
      });

      // 2. Create Virtual Warehouse
      await tx.warehouse.create({
        data: {
          name: `انبار امانی - ${name}`,
          isVirtual: true,
          customerId: customer.id,
        },
      });

      // 3. The ways this partner sells, each with its own commission
      await writeChannels(tx, customer.id, channels);
    });
  } catch (error: any) {
    if (error?.code === 'P2002') return { message: DUPLICATE_CHANNEL_MESSAGE };
    return { message: 'خطا در ایجاد همکار امانی.' };
  }

  revalidatePath('/dashboard', 'layout');
  return { message: 'همکار امانی با موفقیت ایجاد شد.' };
}

export async function updateConsignmentPartner(partnerId: string, prevState: ActionState, formData: FormData): Promise<ActionResult> {
  const denied = await checkPermission('sales.manage');
  if (denied) return denied;
  const validatedFields = PartnerSchema.safeParse({
    name: formData.get('name'),
    phone: formData.get('phone') || undefined,
    address: formData.get('address') || undefined,
    commissionRate: formData.get('commissionRate') || undefined,
  });

  if (!validatedFields.success) {
    return {
      errors: validatedFields.error.flatten().fieldErrors,
      message: 'لطفا فیلدهای الزامی را پر کنید.',
    };
  }

  const { name, phone, address, commissionRate } = validatedFields.data;
  const read = readChannels(formData.get(CHANNELS_FIELD));
  if ('error' in read) return { message: read.error };
  const channels = read.channels;

  try {
    await prisma.$transaction(async (tx: any) => {
      // Find warehouse and customer
      const warehouse = await tx.warehouse.findUnique({
        where: { id: partnerId },
        include: { customer: true },
      });

      if (!warehouse || !warehouse.customerId) {
        throw new Error('همکار یافت نشد.');
      }

      // Update Customer
      await tx.customer.update({
        where: { id: warehouse.customerId },
        data: {
          name,
          phone,
          address,
          // Only a form with no channels section still sets the rate directly.
          commissionRate:
            channels.length === 0 && commissionRate !== undefined ? new Prisma.Decimal(commissionRate) : undefined,
        },
      });

      if (channels.length > 0) await writeChannels(tx, warehouse.customerId, channels);

      // Update Warehouse name if needed
      await tx.warehouse.update({
        where: { id: partnerId },
        data: {
          name: `انبار امانی - ${name}`,
        },
      });
    });
  } catch (error: any) {
    if (error?.code === 'P2002') return { message: DUPLICATE_CHANNEL_MESSAGE };
    const message = error instanceof Error ? error.message : 'خطا در بروزرسانی همکار امانی.';
    return { message };
  }

  revalidatePath('/dashboard', 'layout');
  return { message: 'همکار امانی با موفقیت بروزرسانی شد.', success: true };
}

export async function transferStock(prevState: ActionState, formData: FormData): Promise<ActionResult> {
  const denied = await checkPermission('sales.manage');
  if (denied) return denied;
  const validatedFields = TransferSchema.safeParse({
    sourceWarehouseId: formData.get('sourceWarehouseId'),
    targetWarehouseId: formData.get('targetWarehouseId'),
    productId: formData.get('productId'),
    quantity: formData.get('quantity'),
  });

  if (!validatedFields.success) {
    return {
      errors: validatedFields.error.flatten().fieldErrors,
      message: 'لطفا فیلدهای الزامی را پر کنید.',
    };
  }

  const { sourceWarehouseId, targetWarehouseId, productId, quantity } = validatedFields.data;
  if (sourceWarehouseId === targetWarehouseId) {
    return { message: 'انبار مبدا و مقصد نمی‌توانند یکسان باشند.' };
  }

  try {
    await prisma.$transaction(async (tx: any) => {
      // No stock moves in or out of a warehouse while it is being counted (src/lib/audit-stock-lock.ts).
      await assertNoOpenAudit(tx, [sourceWarehouseId, targetWarehouseId]);
      // Decrement source, only while enough is left: the check is part of the update.
      const taken = await tx.inventory.updateMany({
        where: { productId, warehouseId: sourceWarehouseId, quantity: { gte: quantity } },
        data: {
          quantity: { decrement: quantity },
        },
      });
      if (taken.count === 0) {
        throw new Error('موجودی انبار مبدا کافی نیست.');
      }

      // Increment target
      await tx.inventory.upsert({
        where: {
          productId_warehouseId: {
            productId,
            warehouseId: targetWarehouseId,
          },
        },
        update: {
          quantity: { increment: quantity },
        },
        create: {
          productId,
          warehouseId: targetWarehouseId,
          quantity,
        },
      });

      // Record the movement so it shows up in the warehouse movements tab
      await tx.inventoryMovement.create({
        data: {
          productId,
          fromWarehouseId: sourceWarehouseId,
          toWarehouseId: targetWarehouseId,
          quantity,
          type: 'TRANSFER',
          note: 'انتقال امانی به همکار',
        },
      });
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'خطا در انتقال موجودی.';
    return { message };
  }

  kickSiteHook();
  revalidatePath('/dashboard/consignment/transfer');
  revalidatePath('/dashboard/inventory');
  return { message: 'انتقال موجودی با موفقیت انجام شد.' };
}

/**
 * Send several products to a consignment partner warehouse in one atomic batch.
 */
export async function transferStockBatch(input: {
  sourceWarehouseId: string;
  targetWarehouseId: string;
  items: Array<{ productId: string; quantity: number }>;
}): Promise<ActionResult> {
  const denied = await checkPermission('sales.manage');
  if (denied) return denied;
  const { sourceWarehouseId, targetWarehouseId, items } = input;

  if (!sourceWarehouseId || !targetWarehouseId) {
    return { success: false, message: 'انبار مبدا و مقصد را انتخاب کنید.' };
  }
  if (sourceWarehouseId === targetWarehouseId) {
    return { success: false, message: 'انبار مبدا و مقصد نمی‌توانند یکسان باشند.' };
  }
  const validItems = items.filter((i) => i.productId && i.quantity > 0);
  if (validItems.length === 0) {
    return { success: false, message: 'حداقل یک کالا به لیست اضافه کنید.' };
  }
  // Stock is counted in whole units: 1.5 was rounded by the database, taking 1 and adding 2.
  if (validItems.some((i) => !Number.isInteger(i.quantity))) {
    return { success: false, message: 'تعداد هر کالا باید عددی صحیح باشد.' };
  }

  try {
    await prisma.$transaction(async (tx: any) => {
      // No stock moves in or out of a warehouse while it is being counted (src/lib/audit-stock-lock.ts).
      await assertNoOpenAudit(tx, [sourceWarehouseId, targetWarehouseId]);
      for (const item of validItems) {
        // Only while enough is left: a concurrent transfer or sale cannot drive it below 0.
        const taken = await tx.inventory.updateMany({
          where: { productId: item.productId, warehouseId: sourceWarehouseId, quantity: { gte: item.quantity } },
          data: { quantity: { decrement: item.quantity } },
        });

        if (taken.count === 0) {
          const product = await tx.product.findUnique({ where: { id: item.productId }, select: { name: true } });
          throw new Error(`موجودی انبار مبدا برای «${product?.name ?? item.productId}» کافی نیست.`);
        }

        await tx.inventory.upsert({
          where: { productId_warehouseId: { productId: item.productId, warehouseId: targetWarehouseId } },
          update: { quantity: { increment: item.quantity } },
          create: { productId: item.productId, warehouseId: targetWarehouseId, quantity: item.quantity },
        });

        await tx.inventoryMovement.create({
          data: {
            productId: item.productId,
            fromWarehouseId: sourceWarehouseId,
            toWarehouseId: targetWarehouseId,
            quantity: item.quantity,
            type: 'TRANSFER',
            note: 'انتقال امانی به همکار',
          },
        });
      }
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'خطا در انتقال موجودی.';
    return { success: false, message };
  }

  kickSiteHook();
  revalidatePath('/dashboard/consignment/transfer');
  revalidatePath('/dashboard/inventory');
  return { success: true, message: `انتقال ${validItems.length} کالا با موفقیت انجام شد.` };
}

/**
 * Record a batch of consignment sales reported by a partner for a specific date.
 * The lines are grouped by the partner's sale channel and booked as ONE order
 * per (partner, date, channel), so each order carries a single commission rate.
 * If an unpaid order already exists for that (partner, date, channel), the
 * lines are appended to it instead of creating a new one.
 *
 * Commission model: the partner already deducts their commission BEFORE paying
 * us, so:
 *   - Order.totalAmount = NET amount we are owed (gross − commission)
 *   - ConsignmentCommission records the gross & commission split for reporting,
 *     with the channel's rate and name snapshotted: changing the channel's rate
 *     later never changes an order already booked
 *   - Commission is marked isPaid=true at creation (partner auto-deducted it)
 *
 * Each call books its own COGS and commission expense rows, so the same
 * report must not be booked twice: a submission sent again (a retry after an
 * error, a double click) carries the same requestId — one derived id per
 * channel — and is answered without writing, and lines that are all already on
 * the day's order for their channel are refused until the user confirms them
 * (confirmRepeat) as a genuinely new report.
 */
export async function recordConsignmentSales(input: {
  partnerWarehouseId: string;
  saleDate: string; // ISO date or YYYY-MM-DD
  items: Array<{ productId: string; quantity: number; unitPrice: number; channelId?: string }>;
  requestId?: string;
  confirmRepeat?: boolean;
}): Promise<ActionResult<{ repeatOf: number }>> {
  const denied = await checkPermission('sales.manage');
  if (denied) return denied;
  const validated = BatchSettlementSchema.safeParse(input);
  if (!validated.success) {
    return {
      errors: validated.error.flatten().fieldErrors as any,
      message: 'لطفا فیلدها را به درستی پر کنید.',
    };
  }

  const { partnerWarehouseId, saleDate, items } = validated.data;
  const requestId = readRequestId(input.requestId);
  // Normalise to start-of-day to make per-date matching deterministic
  const day = new Date(saleDate);
  const dayProblem = entryDateProblem(day, 'فروش');
  if (dayProblem) return { message: dayProblem };
  day.setHours(0, 0, 0, 0);
  const dayStart = new Date(day);
  const dayEnd = new Date(day);
  dayEnd.setHours(23, 59, 59, 999);

  try {
    const outcome: { duplicate?: boolean; repeatOf?: number } = await prisma.$transaction(async (tx: any) => {
      // One recording at a time per partner, so a repeat sees the first one's lines.
      await tx.$queryRaw`SELECT id FROM "Warehouse" WHERE id = ${partnerWarehouseId} FOR UPDATE`;

      // 1. Verify partner and warehouse
      const warehouse = await tx.warehouse.findUnique({
        where: { id: partnerWarehouseId },
        include: { customer: { include: { channels: { orderBy: { sortOrder: 'asc' } } } } },
      });
      if (!warehouse || !warehouse.customerId || !warehouse.customer) {
        throw new Error('انبار همکار یا مشتری مرتبط یافت نشد.');
      }

      // 2. Put every line on a channel: the one it names, or the partner's
      //    default. A partner from before channels has none, and its lines
      //    stay channel-less, on the rate that is on the customer.
      type PartnerChannel = { id: string; name: string; commissionRate: number; isDefault: boolean; isActive: boolean };
      const channels: PartnerChannel[] = (warehouse.customer.channels ?? []).map((channel: any) => ({
        id: channel.id,
        name: channel.name,
        commissionRate: Number(channel.commissionRate),
        isDefault: channel.isDefault,
        isActive: channel.isActive,
      }));
      const fallback = defaultChannelOf(channels);
      const legacyRate = warehouse.customer.commissionRate ? Number(warehouse.customer.commissionRate) : 0;

      type Line = (typeof items)[number] & { channel?: PartnerChannel };
      const lines: Line[] = items.map((item) => {
        if (!item.channelId) return { ...item, channel: fallback };
        const channel = channels.find((one) => one.id === item.channelId);
        if (!channel || !channel.isActive) {
          throw new Error('کانال فروش انتخاب‌شده برای این همکار معتبر نیست.');
        }
        return { ...item, channel };
      });

      // Each channel's order books its own money rows, so each carries its own
      // id derived from the submission's: a retry is refused channel by channel.
      const groups = new Map<string, { channel?: PartnerChannel; lines: Line[] }>();
      for (const line of lines) {
        const key = line.channel?.id ?? '';
        const group = groups.get(key) ?? { channel: line.channel, lines: [] };
        group.lines.push(line);
        groups.set(key, group);
      }
      const requestIdFor = (key: string) => (requestId ? (key ? `${requestId}:${key}` : requestId) : null);
      if (requestId) {
        const already = await tx.transaction.findFirst({
          where: { clientRequestId: { in: [...groups.keys()].map((key) => requestIdFor(key) as string) } },
          select: { id: true },
        });
        if (already) return { duplicate: true };
      }

      // No stock leaves the partner's warehouse while it is being counted (src/lib/audit-stock-lock.ts).
      await assertNoOpenAudit(tx, [partnerWarehouseId]);

      // 3. Check stock once per product, over every line that uses it, and
      //    keep the cost for the COGS rows.
      const wanted = new Map<string, number>();
      for (const line of lines) wanted.set(line.productId, (wanted.get(line.productId) ?? 0) + line.quantity);
      const costOf = new Map<string, number>();
      for (const [productId, quantity] of wanted) {
        const stock = await tx.inventory.findUnique({
          where: { productId_warehouseId: { productId, warehouseId: partnerWarehouseId } },
          include: { product: { select: { name: true, costPrice: true } } },
        });
        if (!stock || stock.quantity < quantity) {
          throw new Error(
            `موجودی کافی نیست برای محصول ${stock?.product?.name ?? productId} (موجودی: ${stock?.quantity ?? 0}, درخواست: ${quantity})`,
          );
        }
        costOf.set(productId, Number(stock.product.costPrice || 0));
      }

      // 4. The day's order for each channel, if there is one. Read for every
      //    channel BEFORE writing anything, so a repeat is refused whole.
      const booking = [] as Array<{
        key: string;
        channel?: PartnerChannel;
        lines: Line[];
        order: any | null;
      }>;
      for (const [key, group] of groups) {
        const rate = group.channel ? group.channel.commissionRate : legacyRate;
        // Keyed off paymentStatus so it works for legacy PENDING_PAYMENT orders
        // and new COMPLETED+UNPAID ones alike.
        const order = await tx.order.findFirst({
          where: {
            customerId: warehouse.customerId,
            paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
            // Cancelling an order leaves paymentStatus UNPAID, so without this a
            // new sale is appended to a CANCELLED order: the stock is deducted
            // but the sale is invisible everywhere (settlement lists filter
            // cancelled orders out).
            status: { not: 'CANCELLED' },
            createdAt: { gte: dayStart, lte: dayEnd },
            items: { some: { warehouseId: partnerWarehouseId } },
            // An online line must never land on the in-store order.
            consignmentChannelId: group.channel ? group.channel.id : null,
            // Nor on an order booked at another rate: appending recomputes the
            // whole order's commission, which would rewrite what was booked.
            commissions: rate > 0 ? { some: { commissionRate: new Prisma.Decimal(rate) } } : { none: {} },
          },
          include: { items: true },
        });
        // The same lines booked again onto the same day's order: most likely the
        // same report entered twice. Only an explicit confirmation books them.
        if (
          order &&
          !input.confirmRepeat &&
          group.lines.every((item) =>
            order.items.some(
              (line: any) =>
                line.productId === item.productId &&
                line.quantity === item.quantity &&
                Number(line.price) === item.unitPrice,
            ),
          )
        ) {
          return { repeatOf: order.number as number };
        }
        booking.push({ key, channel: group.channel, lines: group.lines, order });
      }

      // 5. Book each channel's order: append or create, then its commission,
      //    the stock it moves and the expenses it incurs.
      for (const group of booking) {
        const rate = group.channel ? group.channel.commissionRate : legacyRate;
        const grossTotal = group.lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
        const commissionAmount = (grossTotal * rate) / 100;
        // Commission newly incurred in THIS call (for the expense entry)
        let commissionExpenseAmount = 0;
        let order = group.order;

        if (order) {
          // Append items to existing order
          for (const item of group.lines) {
            await tx.orderItem.create({
              data: {
                orderId: order.id,
                productId: item.productId,
                quantity: item.quantity,
                price: new Prisma.Decimal(item.unitPrice),
                warehouseId: partnerWarehouseId,
                status: 'PENDING',
              },
            });
          }
          // Recalculate gross from ALL items, counting only units still sold
          // (returned and exchanged units are no longer owed or commissioned),
          // and the commission on it after the order's discount.
          const allItems = await tx.orderItem.findMany({
            where: { orderId: order.id },
            include: { returns: true, exchanges: true },
          });
          const split = consignmentSplit(
            allItems.reduce((sum: number, it: any) => sum + effectiveQuantity(it) * Number(it.price), 0),
            Number(order.discount ?? 0),
            rate,
          );
          const newGross = split.grossAmount;
          const newCommission = split.commissionAmount;

          await tx.order.update({
            where: { id: order.id },
            data: { totalAmount: new Prisma.Decimal(split.storedTotal) },
          });

          // Update or create the single commission record for the order
          const existingCommission = await tx.consignmentCommission.findFirst({
            where: { orderId: order.id },
          });
          if (existingCommission) {
            // Only the incremental commission is a new expense
            commissionExpenseAmount = newCommission - Number(existingCommission.commissionAmount || 0);
            await tx.consignmentCommission.update({
              where: { id: existingCommission.id },
              data: {
                orderAmount: new Prisma.Decimal(newGross),
                commissionAmount: new Prisma.Decimal(newCommission),
                commissionRate: new Prisma.Decimal(rate),
              },
            });
          } else if (rate > 0) {
            commissionExpenseAmount = newCommission;
            await tx.consignmentCommission.create({
              data: {
                customerId: warehouse.customerId,
                orderId: order.id,
                commissionRate: new Prisma.Decimal(rate),
                channelName: group.channel?.name,
                orderAmount: new Prisma.Decimal(newGross),
                commissionAmount: new Prisma.Decimal(newCommission),
                isPaid: true, // partner already deducted it
                paidDate: new Date(),
              },
            });
          }
        } else {
          // Create new order with all of this channel's items
          order = await tx.order.create({
            data: {
              customerId: warehouse.customerId,
              totalAmount: new Prisma.Decimal(grossTotal - commissionAmount),
              // Standard status (sale happened); settlement tracked via paymentStatus
              status: 'COMPLETED',
              // Lines at a price of 0 owe nothing: settled from the start.
              paymentStatus: grossTotal - commissionAmount > 0 ? 'UNPAID' : 'PAID',
              paidAmount: new Prisma.Decimal(0),
              createdAt: day,
              consignmentChannelId: group.channel?.id,
              items: {
                create: group.lines.map((i) => ({
                  productId: i.productId,
                  quantity: i.quantity,
                  price: new Prisma.Decimal(i.unitPrice),
                  warehouseId: partnerWarehouseId,
                  status: 'PENDING',
                })),
              },
            },
          });

          if (rate > 0) {
            commissionExpenseAmount = commissionAmount;
            await tx.consignmentCommission.create({
              data: {
                customerId: warehouse.customerId,
                orderId: order.id,
                commissionRate: new Prisma.Decimal(rate),
                channelName: group.channel?.name,
                orderAmount: new Prisma.Decimal(grossTotal),
                commissionAmount: new Prisma.Decimal(commissionAmount),
                isPaid: true, // partner already deducted it
                paidDate: new Date(),
              },
            });
          }
        }

        // Decrement partner inventory and record movements. Only while enough
        // is left: a return of the partner's stock does not wait on the lock above.
        for (const item of group.lines) {
          const taken = await tx.inventory.updateMany({
            where: { productId: item.productId, warehouseId: partnerWarehouseId, quantity: { gte: item.quantity } },
            data: { quantity: { decrement: item.quantity } },
          });
          if (taken.count === 0) throw new Error('موجودی همکار هم‌زمان تغییر کرد؛ دوباره تلاش کنید.');
          await tx.inventoryMovement.create({
            data: {
              productId: item.productId,
              fromWarehouseId: partnerWarehouseId,
              quantity: item.quantity,
              type: 'SALE',
              referenceId: order.id,
              note: 'فروش امانی',
            },
          });
        }

        // Record P&L expenses (non-cash): COGS + partner commission.
        // Booked against dedicated EXPENSE accounts whose balance stays 0, so
        // they reduce net profit (P&L sums by type) without touching cash.
        // The first row written for this channel carries its derived requestId.
        const cogsTotal = group.lines.reduce(
          (sum, line) => sum + line.quantity * (costOf.get(line.productId) ?? 0),
          0,
        );
        let firstRow = true;
        const requestIdOnce = () => {
          const id = firstRow ? requestIdFor(group.key) ?? undefined : undefined;
          firstRow = false;
          return id;
        };
        if (cogsTotal > 0) {
          const cogsAccountId = await ensureExpenseAccount(tx, COGS_ACCOUNT_NAME);
          await tx.transaction.create({
            data: {
              type: TransactionType.EXPENSE,
              currency: Currency.TOMAN,
              amount: new Prisma.Decimal(cogsTotal),
              amountInToman: new Prisma.Decimal(cogsTotal),
              rateSnapshot: 1,
              accountId: cogsAccountId,
              category: 'COGS',
              description: `بهای تمام‌شده کالای فروش امانی - سفارش #${order.number}`,
              customerId: warehouse.customerId,
              orderId: order.id,
              clientRequestId: requestIdOnce(),
              date: day,
            },
          });
        }
        if (commissionExpenseAmount > 0) {
          const commAccountId = await ensureExpenseAccount(tx, COMMISSION_ACCOUNT_NAME);
          await tx.transaction.create({
            data: {
              type: TransactionType.EXPENSE,
              currency: Currency.TOMAN,
              amount: new Prisma.Decimal(commissionExpenseAmount),
              amountInToman: new Prisma.Decimal(commissionExpenseAmount),
              rateSnapshot: 1,
              accountId: commAccountId,
              category: 'CONSIGNMENT_COMMISSION',
              description: `کمیسیون همکار امانی - سفارش #${order.number}`,
              customerId: warehouse.customerId,
              orderId: order.id,
              clientRequestId: requestIdOnce(),
              date: day,
            },
          });
        }
      }
      return {};
    });
    if (outcome.duplicate) return { message: DUPLICATE_REQUEST_MESSAGE, success: true };
    if (outcome.repeatOf) {
      return {
        message: `همین اقلام با همین تعداد و قیمت قبلاً در فاکتور #${outcome.repeatOf} برای این تاریخ ثبت شده‌اند. اگر فروش تازه‌ای است، دوباره تأیید کنید.`,
        data: { repeatOf: outcome.repeatOf },
      };
    }
  } catch (error: unknown) {
    if (isDuplicateRequest(error)) return { message: DUPLICATE_REQUEST_MESSAGE, success: true };
    const message = error instanceof Error ? error.message : 'خطا در ثبت فروش امانی.';
    return { message };
  }

  kickSiteHook();
  revalidatePath('/dashboard/consignment/settlement');
  revalidatePath('/dashboard/consignment/reports');
  revalidatePath('/dashboard/consignment/commissions');
  revalidatePath('/dashboard/sales');
  revalidatePath('/dashboard/inventory');
  return { message: 'فروش‌های امانی با موفقیت ثبت شد.', success: true };
}

export async function getConsignmentPartners() {
    await requirePermission('sales.view');
    try {
        const partners = await prisma.warehouse.findMany({
            where: { isVirtual: true, customerId: { not: null }, isArchived: false },
            include: { customer: { include: { channels: { orderBy: { sortOrder: 'asc' } } } } }
        });
        return partners.map((partner: any) => ({
            ...partner,
            customer: partner.customer ? {
                ...partner.customer,
                channels: plainChannels(partner.customer.channels),
                commissionRate: partner.customer.commissionRate ? Number(partner.customer.commissionRate) : undefined,
                // A Decimal is not a plain value: the partner screens are client components.
                creditLimit: Number(partner.customer.creditLimit),
                phone: partner.customer.phone ?? undefined,
                email: partner.customer.email ?? undefined,
                address: partner.customer.address ?? undefined,
                notes: partner.customer.notes ?? undefined,
                wooId: partner.customer.wooId ?? undefined,
                taxId: partner.customer.taxId ?? undefined,
                segment: partner.customer.segment ?? undefined,
            } : undefined,
        }));
    } catch (error) {
        return [];
    }
}

export async function getConsignmentPartnerById(warehouseId: string) {
    await requirePermission('sales.view');
    try {
        const warehouse = await prisma.warehouse.findUnique({
            where: { id: warehouseId },
            include: { customer: { include: { channels: { orderBy: { sortOrder: 'asc' } } } } }
        });
        if (!warehouse || !warehouse.customer) return undefined;
        return {
            ...warehouse,
            customer: {
                ...warehouse.customer,
                channels: plainChannels(warehouse.customer.channels),
                commissionRate: warehouse.customer.commissionRate ? Number(warehouse.customer.commissionRate) : undefined,
                creditLimit: Number(warehouse.customer.creditLimit),
                phone: warehouse.customer.phone ?? undefined,
                email: warehouse.customer.email ?? undefined,
                address: warehouse.customer.address ?? undefined,
                notes: warehouse.customer.notes ?? undefined,
                wooId: warehouse.customer.wooId ?? undefined,
                taxId: warehouse.customer.taxId ?? undefined,
                segment: warehouse.customer.segment ?? undefined,
            },
        };
    } catch (error) {
        return undefined;
    }
}

export async function getPendingSettlements() {
  await requirePermission('sales.view');
  const canSeeCost = await hasPermission('cost.view');
  try {
    const orders = await prisma.order.findMany({
      where: {
        paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
        status: { not: 'CANCELLED' },
        customer: {
          warehouses: { some: { isVirtual: true } },
        },
        // Website orders are paid and reversed only on the website.
        siteReference: null,
        // A POS sale to a partner is an ordinary receivable, paid through «ثبت پرداخت».
        ...CONSIGNMENT_ORDER,
      },
      include: {
        customer: true,
        items: { include: { product: true, returns: true, exchanges: true } },
        commissions: true,
        consignmentChannel: true,
      },
      orderBy: { createdAt: 'desc' },
    });
    return orders.map((order: any) => {
      // Gross is the sum of item prices over the units still sold (reliable
      // for old & new orders, and for lines partly returned or exchanged).
      // Our share = gross − partner commission. Derive it instead of trusting
      // order.totalAmount, which is gross for legacy single-item orders.
      const { grossAmount, commissionAmount, commissionRate, netAmount, paidAmount, remainingAmount } =
        settlementAmounts(order);
      return {
        ...order,
        totalAmount: netAmount,
        paidAmount,
        remainingAmount,
        grossAmount,
        commissionAmount,
        commissionRate,
        channelId: order.consignmentChannelId ?? undefined,
        channelName: channelNameOf(order),
        discount: order.discount ? Number(order.discount) : undefined,
        items: order.items.map((item: any) => {
          const { costPrice, ...product } = item.product;
          const { returns, exchanges, ...line } = item;
          return {
            ...line,
            soldQuantity: effectiveQuantity(item),
            price: Number(item.price),
            product: canSeeCost ? item.product : product,
          };
        }),
      };
    });
  } catch (error) {
    console.error('Error fetching pending settlements:', error);
    return [];
  }
}

const PaymentSchema = z.object({
  orderId: z.string().min(1),
  accountId: z.string().min(1, 'حساب مقصد الزامی است'),
  amount: z.coerce.number().positive('مبلغ باید بزرگتر از صفر باشد').optional(),
  paymentDate: z.string().optional(),
});

/**
 * Record a payment from a consignment partner against an order.
 * Supports PARTIAL payments — if amount < remaining, order stays
 * PENDING_PAYMENT with paymentStatus = PARTIAL.
 *
 * If no amount is provided, the full remaining balance is paid. The amount is
 * in Toman and lands on a bank or cash account in that account's currency.
 * The payment row carries the order and the form's requestId, so a
 * submission sent twice is booked once.
 */
export async function paySettlement(prevState: ActionState, formData: FormData): Promise<ActionResult> {
  const denied = await checkPermission('sales.manage');
  if (denied) return denied;
  const validatedFields = PaymentSchema.safeParse({
    orderId: formData.get('orderId'),
    accountId: formData.get('accountId'),
    amount: formData.get('amount') || undefined,
    paymentDate: formData.get('paymentDate') || undefined,
  });

  if (!validatedFields.success) {
    return { message: 'اطلاعات پرداخت نامعتبر است.' };
  }

  const { orderId, accountId, amount, paymentDate } = validatedFields.data;
  const paidOn = readEntryDate(paymentDate, 'پرداخت');
  if (!paidOn.ok) return { message: paidOn.error };
  const requestId = readRequestId(formData.get('requestId'));
  const receiptUrl = readReceiptRef(formData.get('receiptUrl'));
  if (receiptUrl === null) return { message: INVALID_RECEIPT_MESSAGE };

  try {
    const outcome = await prisma.$transaction(async (tx: any) => {
      // Payments on one order run one after the other; the second re-checks
      // the remaining amount the first one left.
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
      if (requestId && (await tx.transaction.findUnique({ where: { clientRequestId: requestId }, select: { id: true } }))) {
        return 'duplicate';
      }

      // 1. Get Order with items + commission so we can derive the net payable
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: { items: { include: { returns: true, exchanges: true, warehouse: { select: { isVirtual: true } } } }, commissions: true },
      });

      if (!order) {
        throw new Error('سفارش یافت نشد.');
      }
      if (order.siteReference) {
        throw new Error(WEBSITE_ORDER_LOCKED);
      }
      if (!isConsignmentOrder(order)) {
        throw new Error(NOT_CONSIGNMENT_MESSAGE);
      }
      if (order.status === 'CANCELLED') {
        throw new Error('این سفارش لغو شده است و نمی‌توان برای آن پرداخت ثبت کرد.');
      }
      if (order.paymentStatus === 'PAID') {
        throw new Error('این سفارش قبلاً به طور کامل پرداخت شده است.');
      }

      // Net payable = gross (units still sold) − partner commission. Derived
      // so it is correct for both legacy (gross-stored) and new (net-stored)
      // orders, and after returns and exchanges.
      const { storedTotal, netAmount: netPayable, paidAmount: currentPaid, remainingAmount: remaining } =
        settlementAmounts(order);
      const payAmount = amount ?? remaining;

      if (payAmount <= 0) {
        throw new Error('مبلغ پرداخت باید بزرگتر از صفر باشد.');
      }
      if (payAmount > remaining + 0.01) {
        throw new Error(`مبلغ پرداخت (${payAmount.toLocaleString('fa-IR')}) از مبلغ باقیمانده (${remaining.toLocaleString('fa-IR')}) بیشتر است.`);
      }

      // 2. The money lands on a real bank or cash account, in its currency.
      const account = await tx.account.findUnique({ where: { id: accountId } });
      if (!account) {
        throw new Error('حساب مقصد یافت نشد.');
      }
      if (account.type !== 'BANK' && account.type !== 'CASH') {
        throw new Error('حساب مقصد باید از نوع بانک یا صندوق باشد.');
      }
      const converted = await inAccountCurrency(tx, account, payAmount);

      // 3. Create INCOME transaction for this payment
      const transaction = await tx.transaction.create({
        data: {
          currency: account.currency,
          type: TransactionType.INCOME,
          accountId,
          amount: new Prisma.Decimal(converted.amount),
          amountInToman: new Prisma.Decimal(payAmount),
          rateSnapshot: new Prisma.Decimal(converted.rate),
          date: paidOn.date,
          description: `تسویه فروش امانی - سفارش #${order.number}${
            payAmount < remaining ? ' (پرداخت جزئی)' : ''
          }`,
          customerId: order.customerId ?? undefined,
          orderId,
          receiptUrl,
          clientRequestId: requestId ?? undefined,
        },
      });

      // 4. Update account balance
      await tx.account.update({
        where: { id: accountId },
        data: { balance: { increment: new Prisma.Decimal(converted.amount) } },
      });

      // 5. Update order paid status against the NET payable. The sale amount
      //    (totalAmount) is the sale's, kept by the sale, returns and exchanges.
      const newPaid = currentPaid + payAmount;
      const fullyPaid = newPaid >= netPayable - 0.01;

      await tx.order.update({
        where: { id: orderId },
        data: {
          paidAmount: new Prisma.Decimal(newPaid),
          paymentStatus: fullyPaid ? 'PAID' : 'PARTIAL',
          // Store the total net of the partner's commission, over the units still sold
          // (before the discount, as Order.totalAmount always is). A legacy order stored
          // gross is normalised here; a net one keeps the same figure.
          totalAmount: new Prisma.Decimal(storedTotal),
          // Always standard COMPLETED (also normalises legacy PENDING_PAYMENT)
          status: 'COMPLETED',
          // Only set transactionId for full payment (preserves last-payment ref)
          transactionId: fullyPaid ? transaction.id : order.transactionId,
        },
      });
      return 'done';
    });
    if (outcome === 'duplicate') return { message: DUPLICATE_REQUEST_MESSAGE, success: true };
  } catch (error: unknown) {
    if (isDuplicateRequest(error)) return { message: DUPLICATE_REQUEST_MESSAGE, success: true };
    const message = error instanceof Error ? error.message : 'خطا در ثبت پرداخت.';
    return { message };
  }

  revalidatePath('/dashboard/consignment/settlement');
  revalidatePath('/dashboard/consignment/reports');
  revalidatePath('/dashboard/consignment/commissions');
  revalidatePath('/dashboard/accounting');
  return { message: 'پرداخت با موفقیت ثبت شد.', success: true };
}

/**
 * Close a consignment invoice whose money was collected outside the ERP and is
 * already in the account balances (a balance correction took it in). It books
 * nothing — no money row, no account balance, no stock — it only records that
 * the partner owes nothing more on this invoice. Admin only, written to the
 * activity log and tagged on the invoice, and refused when the screen showed a
 * different remaining amount than the invoice has now.
 */
export async function markSettlementPaidOutside(orderId: string, expectedRemaining: number): Promise<ActionResult> {
  if ((await getCurrentRole()) !== 'ADMIN') {
    return { success: false, message: 'دسترسی غیرمجاز — فقط مدیر سیستم می‌تواند فاکتور را بدون ثبت پول تسویه‌شده کند.' };
  }
  try {
    const closed = await prisma.$transaction(async (tx: any) => {
      const locked = await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
      if (locked.length === 0) throw new Error('فاکتور یافت نشد.');
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: { items: { include: { returns: true, exchanges: true, warehouse: { select: { isVirtual: true } } } }, commissions: true },
      });
      if (order.status === 'CANCELLED') throw new Error('این فاکتور لغو شده است.');
      if (order.siteReference !== null) throw new Error(WEBSITE_ORDER_LOCKED);
      if (!isConsignmentOrder(order)) throw new Error(NOT_CONSIGNMENT_MESSAGE);

      const { storedTotal, paidAmount, remainingAmount } = settlementAmounts(order);
      if (remainingAmount <= 0.01) throw new Error('این فاکتور مانده‌ای ندارد.');
      if (Math.abs(remainingAmount - expectedRemaining) > 0.5) {
        throw new Error('مانده این فاکتور از زمان باز شدن صفحه تغییر کرده است؛ صفحه را تازه کنید.');
      }

      await tx.order.update({
        where: { id: orderId },
        data: {
          paidAmount: new Prisma.Decimal(paidAmount + remainingAmount),
          paymentStatus: 'PAID',
          // As a full payment stores it (paySettlement): net of the partner's commission.
          totalAmount: new Prisma.Decimal(storedTotal),
          status: 'COMPLETED',
          tags: { push: 'تسویه بیرون از سیستم' },
        },
      });
      return { number: order.number as number, amount: remainingAmount };
    });

    const session = await auth();
    await logActivity(
      session?.user?.id,
      'SETTLE_OUTSIDE',
      `فاکتور امانی #${closed.number} پرداخت‌شده ثبت شد، بدون ثبت پول (مانده ${Math.round(closed.amount).toLocaleString('en-US')} تومان بیرون از سیستم دریافت شده بود).`,
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'خطا در ثبت تسویه.';
    return { success: false, message };
  }

  revalidatePath('/dashboard/consignment/settlement');
  revalidatePath('/dashboard/consignment/reports');
  revalidatePath('/dashboard/consignment/commissions');
  return { success: true, message: 'فاکتور پرداخت‌شده ثبت شد؛ هیچ پولی جابه‌جا نشد.' };
}

/**
 * Fully delete a consignment settlement order and reverse everything it
 * caused:
 *  - sold goods go back to the partner's virtual warehouse (unless the order
 *    was already CANCELLED via sales history, which already restored stock)
 *  - every money row of the order is deleted and what it did to its
 *    account's balance is undone: rows linked by orderId (checkout,
 *    «ثبت پرداخت», settlement payments, return refunds, exchange
 *    differences), the checkout row (Order.transactionId), and older rows
 *    that only name «سفارش #N» in their description
 *  - non-cash COGS / commission EXPENSE transactions are deleted (they sit on
 *    EXPENSE accounts whose balance they never moved)
 *  - returns, exchanges, commission rows, SALE movements, items and the order
 *    itself are removed
 * Removing the order also removes it from sales history (same table).
 * Deleting money that reached a bank or cash account is for an admin only.
 */
export async function deleteConsignmentOrder(
  orderId: string,
): Promise<ActionResult> {
  const denied = await checkPermission('sales.manage');
  if (denied) return denied;
  const isAdmin = (await getCurrentRole()) === 'ADMIN';
  try {
    await prisma.$transaction(async (tx: any) => {
      // A payment, return or exchange on this order either committed before
      // this point or waits here and then finds the order gone, so none of its
      // money is left behind unlinked.
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: {
          items: { include: { product: true, warehouse: { select: { isVirtual: true } } } },
          commissions: true,
          customer: { include: { warehouses: { where: { isVirtual: true } } } },
        },
      });
      if (!order) throw new Error('سفارش یافت نشد.');
      if (order.siteReference) throw new Error(WEBSITE_ORDER_LOCKED);
      // A POS sale to a partner is cancelled like any sale, from the sales history.
      if (!order.customer?.warehouses?.length || !isConsignmentOrder(order)) {
        throw new Error('این سفارش یک فاکتور امانی نیست.');
      }

      const alreadyCancelled = order.status === 'CANCELLED';

      // 1. Return sold goods to the partner warehouse (skip if a prior
      //    cancellation already restored them).
      if (!alreadyCancelled) {
        // Same never-skip contract as cancelOrder: lines whose warehouse was
        // never recorded (or was blanked when a warehouse was deleted) are
        // resolved through the shared fallback instead of being dropped.
        for (const item of order.items) {
          await restoreOrderItemStock(
            tx,
            order as any,
            item as any,
            (item as any).product?.name ?? item.productId,
            order.number,
          );
        }
      }

      // 2. Reverse all related transactions: every row linked to the order,
      //    its checkout row, and older rows written before rows were linked,
      //    matched by the exact order number in the wording the app itself
      //    writes for an order's money (guard against #19 vs #197). A row typed
      //    by hand that names the order (a courier cost «... سفارش #N») moved
      //    money for its own reason and stays.
      const candidates = await tx.transaction.findMany({
        where: {
          OR: [
            { orderId },
            ...(order.transactionId ? [{ id: order.transactionId }] : []),
            { description: { contains: `سفارش #${order.number}` } },
          ],
        },
        include: { account: true },
      });
      const appWording = new RegExp(
        `^(دریافت بابت|تسویه فروش امانی -|تسویه حساب امانی -|بهای تمام\u200cشده کالای فروش امانی -|کمیسیون همکار امانی -|عودت کالا -|تعویض کالا -|پرداخت فاکتور .+ -) سفارش #${order.number}(?!\\d)`,
      );
      const moneyRows = candidates.filter(
        (trx: any) =>
          trx.orderId === orderId ||
          trx.id === order.transactionId ||
          (trx.orderId == null &&
            (trx.type === TransactionType.INCOME || trx.type === TransactionType.EXPENSE) &&
            (trx.customerId == null || trx.customerId === order.customerId) &&
            appWording.test(trx.description ?? '')),
      );
      // The COGS and commission rows sit on EXPENSE accounts kept at 0 and never
      // moved a balance. Every other row did, whatever its account: the old
      // settlement modal let a payment land on an EXPENSE account and raised it.
      const movedCash = (trx: any) =>
        !!trx.account &&
        !(trx.account.type === 'EXPENSE' && (trx.category === 'COGS' || trx.category === 'CONSIGNMENT_COMMISSION'));
      if (!isAdmin && moneyRows.some(movedCash)) {
        throw new Error('دسترسی غیرمجاز — این فاکتور پرداخت یا بازپرداخت ثبت‌شده دارد و فقط مدیر سیستم می‌تواند آن را حذف کند.');
      }
      // A payment a bank check confirmed stays (src/lib/bank-check-lock.ts).
      const locked = await bankCheckLock(tx, moneyRows.filter(movedCash).map((trx: any) => trx.id));
      if (locked) throw new Error(locked);
      for (const trx of moneyRows) {
        // Undo exactly what the row did to its account, in the account's currency.
        if (movedCash(trx)) {
          await tx.account.update({
            where: { id: trx.accountId },
            data: { balance: { increment: -balanceEffect(trx) } },
          });
        }
        await tx.transaction.delete({ where: { id: trx.id } });
      }

      // 3. Remove SALE movements created for this order.
      await tx.inventoryMovement.deleteMany({ where: { referenceId: orderId } });

      // 4. Remove commissions, returns, exchanges, items, and the order itself.
      //    Credit the customer spent on it or got from its exchanges goes too,
      //    like its money rows above.
      await tx.customerCredit.deleteMany({ where: { orderId } });
      await tx.consignmentCommission.deleteMany({ where: { orderId } });
      await tx.orderExchange.deleteMany({ where: { orderId } });
      await tx.orderReturn.deleteMany({ where: { orderId } });
      await tx.orderItem.deleteMany({ where: { orderId } });
      await tx.order.delete({ where: { id: orderId } });
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : 'خطا در حذف فاکتور امانی.';
    return { message };
  }

  kickSiteHook();
  revalidatePath('/dashboard/consignment/settlement');
  revalidatePath('/dashboard/consignment/reports');
  revalidatePath('/dashboard/consignment/commissions');
  revalidatePath('/dashboard/consignment/statement');
  revalidatePath('/dashboard/sales/history');
  revalidatePath('/dashboard/accounting');
  revalidatePath('/dashboard/inventory');
  return { message: 'فاکتور امانی با موفقیت حذف شد.', success: true };
}

const ReturnSchema = z.object({
  partnerWarehouseId: z.string().min(1, 'انبار همکار الزامی است'),
  targetWarehouseId: z.string().min(1, 'انبار مقصد الزامی است'),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        quantity: z.coerce.number().int().min(1),
      }),
    )
    .min(1, 'حداقل یک قلم کالا باید انتخاب شود'),
});

/**
 * Return UNSOLD consignment goods from a partner's virtual warehouse back to a
 * real warehouse. Pure inventory move, no financial impact (the goods were
 * never sold, so no revenue/commission is involved).
 */
export async function returnConsignmentStock(input: {
  partnerWarehouseId: string;
  targetWarehouseId: string;
  items: Array<{ productId: string; quantity: number }>;
}): Promise<ActionResult> {
  const denied = await checkPermission('sales.manage');
  if (denied) return denied;
  const validated = ReturnSchema.safeParse(input);
  if (!validated.success) {
    return {
      errors: validated.error.flatten().fieldErrors as any,
      message: 'لطفا فیلدها را به درستی پر کنید.',
    };
  }

  const { partnerWarehouseId, targetWarehouseId, items } = validated.data;

  if (partnerWarehouseId === targetWarehouseId) {
    return { message: 'انبار مبدا و مقصد نمی‌توانند یکسان باشند.' };
  }

  try {
    await prisma.$transaction(async (tx: any) => {
      const partner = await tx.warehouse.findUnique({
        where: { id: partnerWarehouseId },
      });
      if (!partner || !partner.isVirtual) {
        throw new Error('انبار مبدا یک انبار امانی معتبر نیست.');
      }
      // No stock moves in or out of a warehouse while it is being counted (src/lib/audit-stock-lock.ts).
      await assertNoOpenAudit(tx, [partnerWarehouseId, targetWarehouseId]);

      for (const item of items) {
        const stock = await tx.inventory.findUnique({
          where: {
            productId_warehouseId: {
              productId: item.productId,
              warehouseId: partnerWarehouseId,
            },
          },
          include: { product: { select: { name: true } } },
        });
        if (!stock || stock.quantity < item.quantity) {
          throw new Error(
            `موجودی کافی نیست برای ${stock?.product?.name ?? item.productId} (موجودی: ${stock?.quantity ?? 0}، درخواست: ${item.quantity})`,
          );
        }

        // Only while enough is left, should a sale have taken some meanwhile.
        const taken = await tx.inventory.updateMany({
          where: { productId: item.productId, warehouseId: partnerWarehouseId, quantity: { gte: item.quantity } },
          data: { quantity: { decrement: item.quantity } },
        });
        if (taken.count === 0) {
          throw new Error(
            `موجودی کافی نیست برای ${stock.product?.name ?? item.productId} (درخواست: ${item.quantity})`,
          );
        }

        await tx.inventory.upsert({
          where: {
            productId_warehouseId: {
              productId: item.productId,
              warehouseId: targetWarehouseId,
            },
          },
          update: { quantity: { increment: item.quantity } },
          create: {
            productId: item.productId,
            warehouseId: targetWarehouseId,
            quantity: item.quantity,
          },
        });

        await tx.inventoryMovement.create({
          data: {
            productId: item.productId,
            fromWarehouseId: partnerWarehouseId,
            toWarehouseId: targetWarehouseId,
            quantity: item.quantity,
            type: 'RETURN',
            note: 'برگشت کالای فروش‌نرفته امانی',
          },
        });
      }
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'خطا در ثبت برگشت کالا.';
    return { message };
  }

  kickSiteHook();
  revalidatePath('/dashboard/consignment/return');
  revalidatePath('/dashboard/consignment/reports');
  revalidatePath('/dashboard/inventory');
  return { message: 'برگشت کالای امانی با موفقیت ثبت شد.', success: true };
}

/**
 * Full account statement for a single consignment partner: goods sent /
 * returned / sold, current stock at partner, and the financial split
 * (gross sales, partner commission, our net share, received, balance).
 */
export async function getPartnerStatement(partnerWarehouseId: string) {
  await requirePermission('sales.view');
  const canSeeCost = await hasPermission('cost.view');
  try {
    const warehouse = await prisma.warehouse.findUnique({
      where: { id: partnerWarehouseId },
      include: {
        customer: { include: { channels: { orderBy: { sortOrder: 'asc' } } } },
        inventory: { include: { product: true } },
      },
    });
    if (!warehouse || !warehouse.customerId || !warehouse.customer) {
      return undefined;
    }

    const [returned, orders] = await Promise.all([
      // Every return of unsold goods, not a page of the latest movements.
      prisma.inventoryMovement.aggregate({
        where: { fromWarehouseId: partnerWarehouseId, type: 'RETURN' },
        _sum: { quantity: true },
      }),
      prisma.order.findMany({
        where: {
          customerId: warehouse.customerId,
          status: { not: 'CANCELLED' },
          items: { some: { warehouseId: partnerWarehouseId } },
        },
        include: {
          items: { include: { returns: true, exchanges: true } },
          commissions: true,
          consignmentChannel: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    // Sold = sum of item quantities across non-cancelled orders (reliable,
    // unlike SALE movements which only exist for sales recorded after the
    // movement table was introduced).
    const soldQty = orders.reduce(
      (s: number, o: any) =>
        s +
        o.items
          .filter((it: any) => it.warehouseId === partnerWarehouseId)
          .reduce((q: number, it: any) => q + it.quantity, 0),
      0,
    );
    const returnedQty = returned._sum.quantity ?? 0;

    const currentStockQty = warehouse.inventory.reduce(
      (s: number, inv: any) => s + inv.quantity,
      0,
    );
    // Conservation identity: everything ever sent to the partner is either
    // still in stock, sold, or returned. Robust even when historical TRANSFER
    // movements were never recorded.
    const sentQty = currentStockQty + soldQty + returnedQty;
    // Stock at cost, of the stock product types (src/lib/stock-levels.ts): null without cost.view.
    const currentStockValue = canSeeCost
      ? warehouse.inventory.filter((inv: any) => holdsStock(inv.product.productType)).reduce(
          (s: number, inv: any) => s + inv.quantity * Number(inv.product.costPrice || 0),
          0,
        )
      : null;

    // Money is counted over the units still sold (returned and exchanged
    // units are neither owed nor commissioned), as in the settlement list.
    let grossSales = 0;
    let commissionTotal = 0;
    let receivedTotal = 0;
    // The same money, split by the channel each order was sold through.
    const perChannel = new Map<string, { channel: string; gross: number; commission: number; net: number }>();
    for (const order of orders) {
      const amounts = settlementAmounts(order);
      grossSales += amounts.grossAmount;
      commissionTotal += amounts.commissionAmount;
      receivedTotal += amounts.paidAmount;
      const name = channelNameOf(order);
      const row = perChannel.get(name) ?? { channel: name, gross: 0, commission: 0, net: 0 };
      row.gross += amounts.grossAmount;
      row.commission += amounts.commissionAmount;
      row.net += amounts.netAmount;
      perChannel.set(name, row);
    }
    const ourShare = grossSales - commissionTotal;
    const balance = ourShare - receivedTotal;

    return {
      partner: {
        warehouseId: warehouse.id,
        name: warehouse.customer.name,
        phone: warehouse.customer.phone ?? undefined,
        commissionRate: warehouse.customer.commissionRate
          ? Number(warehouse.customer.commissionRate)
          : 0,
        channels: plainChannels(warehouse.customer.channels),
      },
      logistics: { sentQty, returnedQty, soldQty, currentStockQty, currentStockValue },
      financials: {
        grossSales,
        commissionTotal,
        ourShare,
        receivedTotal,
        balance,
        byChannel: [...perChannel.values()].sort((a, b) => b.gross - a.gross),
      },
      currentStock: warehouse.inventory
        .filter((inv: any) => inv.quantity !== 0)
        .map((inv: any) => ({
          productName: inv.product.name,
          sku: inv.product.sku,
          quantity: inv.quantity,
        })),
      orders: orders.map((o: any) => {
        const { grossAmount: gross, commissionAmount: commission } = settlementAmounts(o);
        return {
          id: o.id,
          number: o.number,
          createdAt: o.createdAt,
          itemCount: o.items.length,
          channel: channelNameOf(o),
          gross,
          commission,
          net: gross - commission,
          paid: Number(o.paidAmount || 0),
          paymentStatus: o.paymentStatus,
        };
      }),
    };
  } catch (error) {
    console.error('Error building partner statement:', error);
    return undefined;
  }
}
