'use server';

import { PrismaClient } from '@prisma/client';

import { prisma } from '@/lib/prisma';
import { formatJalaliDate } from '@/lib/date-utils';
import { hasPermission, requirePermission } from '@/lib/access';
import { holdsStock, stockLevel } from '@/lib/stock-levels';
import { SALE_LINE_INCLUDE, netLineSale } from '@/lib/product-sales';

// const prisma = new PrismaClient();

/**
 * Get complete product details with all analytics
 */
export async function getProductDetail(productId: string) {
  await requirePermission('stock.view');
  const [canSeeCost, canSeeSellPrice] = await Promise.all([hasPermission('cost.view'), hasPermission('sales.view')]);
  try {
    const product = await prisma.product.findUnique({
      where: { id: productId },
      select: {
        id: true,
        name: true,
        sku: true,
        barcode: true,
        productType: true,
        webId: true,
        taxGoodsId: true,
        costPrice: canSeeCost,
        sellPrice: canSeeSellPrice,
        image: true,
        imageUrl: true,
        siteUrl: true,
        createdAt: true,
        updatedAt: true,
        inventory: {
          include: {
            warehouse: true
          }
        }
      }
    });

    if (!product) {
      return undefined;
    }

    // Calculate totals
    const totalStock = product.inventory.reduce((sum: any, inv: any) => sum + inv.quantity, 0);
    const availableStock = product.inventory
      .filter((inv: any) => !inv.warehouse.isVirtual)
      .reduce((sum: any, inv: any) => sum + inv.quantity, 0);

    return {
      id: product.id,
      name: product.name,
      sku: product.sku,
      barcode: product.barcode ?? undefined,
      // For editing from the product page: without them the form would reset the type and the site ID.
      productType: product.productType,
      webId: product.webId ?? undefined,
      taxGoodsId: product.taxGoodsId ?? undefined,
      image: product.image ?? undefined,
      imageUrl: product.imageUrl ?? undefined,
      siteUrl: product.siteUrl ?? undefined,
      ...(canSeeCost ? { costPrice: Number(product.costPrice) } : {}),
      ...(canSeeSellPrice ? { sellPrice: Number(product.sellPrice) } : {}),
      totalStock,
      availableStock,
      // Only a stock product type has stock value (src/lib/stock-levels.ts).
      ...(canSeeCost ? { stockValue: holdsStock(product.productType) ? totalStock * Number(product.costPrice) : 0 } : {}),
      createdAt: product.createdAt,
      updatedAt: product.updatedAt
    };
  } catch (error) {
    console.error('Error fetching product detail:', error);
    return undefined;
  }
}

/**
 * Get stock breakdown by warehouse
 */
export async function getProductStockBreakdown(productId: string) {
  await requirePermission('stock.view');
  try {
    const inventory = await prisma.inventory.findMany({
      where: { productId },
      include: {
        warehouse: true
      }
    });

    return inventory.map((inv: any) => ({
      warehouseId: inv.warehouse.id,
      warehouseName: inv.warehouse.name,
      isVirtual: inv.warehouse.isVirtual,
      quantity: inv.quantity,
      status: stockLevel(inv.quantity)
    }));
  } catch (error) {
    console.error('Error fetching stock breakdown:', error);
    return [];
  }
}

/**
 * Get product sales analytics
 */
export async function getProductSalesAnalytics(productId: string) {
  await requirePermission('stock.view');
  const canSeeSellPrice = await hasPermission('sales.view');
  try {
    // Get all order items for this product
    const orderItems = await prisma.orderItem.findMany({
      where: {
        productId,
        order: {
          status: {
            not: 'CANCELLED'
          }
        }
      },
      include: {
        ...SALE_LINE_INCLUDE,
        order: {
          select: {
            createdAt: true,
            status: true,
            discount: true,
            items: { include: SALE_LINE_INCLUDE },
          }
        }
      }
    });

    // Calculate metrics: units net of returns and exchanges, revenue net of the order's discount too.
    const sold: Array<{ units: number; revenue: number }> = orderItems.map((item: any) => netLineSale(item, item.order));
    const totalUnitsSold = sold.reduce((sum, line) => sum + line.units, 0);
    const totalRevenue = sold.reduce((sum, line) => sum + line.revenue, 0);
    const avgSellingPrice = totalUnitsSold > 0 ? totalRevenue / totalUnitsSold : 0;

    // Calculate velocity (items per time period)
    const oldestOrder = orderItems.length > 0 
      ? new Date(Math.min(...orderItems.map((item: any) => item.order.createdAt.getTime())))
      : new Date();
    const daysSinceFirstSale = (Date.now() - oldestOrder.getTime()) / (1000 * 60 * 60 * 24);
    const weeksSinceFirstSale = daysSinceFirstSale / 7;
    const monthsSinceFirstSale = daysSinceFirstSale / 30;
    const yearsSinceFirstSale = daysSinceFirstSale / 365;

    return {
      totalUnitsSold,
      // Money from sell prices: units and velocity only, without sales.view.
      ...(canSeeSellPrice ? { totalRevenue, avgSellingPrice } : {}),
      velocityPerWeek: weeksSinceFirstSale > 0 ? totalUnitsSold / weeksSinceFirstSale : 0,
      velocityPerMonth: monthsSinceFirstSale > 0 ? totalUnitsSold / monthsSinceFirstSale : 0,
      velocityPerYear: yearsSinceFirstSale > 0 ? totalUnitsSold / yearsSinceFirstSale : 0
    };
  } catch (error) {
    console.error('Error fetching sales analytics:', error);
    return {
      totalUnitsSold: 0,
      totalRevenue: 0,
      avgSellingPrice: 0,
      velocityPerWeek: 0,
      velocityPerMonth: 0,
      velocityPerYear: 0
    };
  }
}

/**
 * Get product movement history
 */
export async function getProductMovementHistory(productId: string, limit: number = 20) {
  await requirePermission('stock.view');
  try {
    // Get sales from orders
    const sales = await prisma.orderItem.findMany({
      where: { productId },
      include: {
        order: {
          select: {
            createdAt: true,
            status: true,
            customer: {
              select: {
                name: true
              }
            }
          }
        }
      },
      orderBy: {
        order: {
          createdAt: 'desc'
        }
      },
      take: limit
    });

    // Get purchases from purchase orders
    const purchases = await prisma.purchaseOrderItem.findMany({
      where: { productId },
      include: {
        purchaseOrder: {
          select: {
            createdAt: true,
            status: true,
            supplier: {
              select: {
                name: true
              }
            }
          }
        }
      },
      orderBy: {
        purchaseOrder: {
          createdAt: 'desc'
        }
      },
      take: limit
    });

    // Combine and format movements
    const movements = [
      ...sales.map((item: any) => ({
        id: item.id,
        date: item.order.createdAt,
        dateFormatted: formatJalaliDate(item.order.createdAt, 'jYYYY/jMM/jDD HH:mm'),
        type: 'SALE' as const,
        quantity: -item.quantity,
        reference: item.order.customer?.name || 'مشتری عمومی',
        status: item.order.status
      })),
      ...purchases.map((item: any) => ({
        id: item.id,
        date: item.purchaseOrder.createdAt,
        dateFormatted: formatJalaliDate(item.purchaseOrder.createdAt, 'jYYYY/jMM/jDD HH:mm'),
        type: 'PURCHASE' as const,
        quantity: item.quantity,
        reference: item.purchaseOrder.supplier.name,
        status: item.purchaseOrder.status
      }))
    ];

    // Sort by date descending and limit
    return movements
      .sort((a: any, b: any) => b.date.getTime() - a.date.getTime())
      .slice(0, limit);
  } catch (error) {
    console.error('Error fetching movement history:', error);
    return [];
  }
}

const JALALI_MONTH = new Intl.DateTimeFormat('en-US-u-ca-persian-nu-latn', {
  timeZone: 'Asia/Tehran',
  year: 'numeric',
  month: '2-digit',
});

/**
 * Get sales history for chart (last N months)
 */
export async function getProductSalesHistory(productId: string, months: number = 12) {
  await requirePermission('stock.view');
  const canSeeSellPrice = await hasPermission('sales.view');
  try {
    const startDate = new Date();
    startDate.setMonth(startDate.getMonth() - months);

    // Use Prisma query instead of raw SQL for better compatibility
    const orderItems = await prisma.orderItem.findMany({
      where: {
        productId,
        order: {
          createdAt: {
            gte: startDate
          },
          status: {
            not: 'CANCELLED'
          }
        }
      },
      include: {
        ...SALE_LINE_INCLUDE,
        order: {
          select: {
            createdAt: true,
            discount: true,
            items: { include: SALE_LINE_INCLUDE },
          }
        }
      }
    });

    // Group by Jalali month in Tehran time: the chart names each key by its Jalali month (07 is مهر).
    const monthlyData = new Map<string, { units: number; revenue: number }>();
    
    orderItems.forEach((item: any) => {
      const parts = JALALI_MONTH.formatToParts(new Date(item.order.createdAt));
      const monthKey = `${parts.find((p) => p.type === 'year')!.value}-${parts.find((p) => p.type === 'month')!.value}`;
      
      // Net of returns, exchanges and the order's discount, as on the sales cards above the chart.
      const sold = netLineSale(item, item.order);
      const existing = monthlyData.get(monthKey) || { units: 0, revenue: 0 };
      existing.units += sold.units;
      existing.revenue += sold.revenue;
      monthlyData.set(monthKey, existing);
    });

    // Convert to array and sort
    return Array.from(monthlyData.entries())
      .map(([month, data]) => ({
        month,
        units: data.units,
        ...(canSeeSellPrice ? { revenue: data.revenue } : {}),
      }))
      .sort((a: any, b: any) => a.month.localeCompare(b.month));
  } catch (error) {
    console.error('Error fetching sales history:', error);
    return [];
  }
}
