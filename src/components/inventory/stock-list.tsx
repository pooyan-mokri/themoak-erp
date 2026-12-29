'use client';

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Search } from 'lucide-react';
import { useState } from 'react';
import { stockLevel } from '@/lib/stock-levels';
import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportColumn } from '@/lib/list-export';

interface InventoryItem {
  productId: string;
  quantity: number;
  product: {
    name: string;
    sku: string;
    costPrice?: any;
    sellPrice?: any;
  };
}

interface StockListProps {
  inventory: InventoryItem[];
  canSeeCost: boolean;
  /** The export's title, e.g. the warehouse's name. */
  exportTitle?: string;
}

const STATUS_LABEL = { OUT: 'ناموجود', LOW: 'کم‌موجودی', OK: 'موجود' } as const;

export function StockList({ inventory, canSeeCost, exportTitle = 'موجودی انبار' }: StockListProps) {
  const [searchTerm, setSearchTerm] = useState('');

  const filteredInventory = inventory.filter((item) =>
    item.product.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
    item.product.sku.toLowerCase().includes(searchTerm.toLowerCase())
  );

  const exportColumns: ExportColumn<InventoryItem>[] = [
    { header: 'نام کالا', value: (item) => item.product.name },
    { header: 'کد (SKU)', value: (item) => item.product.sku },
    { header: 'موجودی', value: (item) => item.quantity, kind: 'number' },
    // Cost columns only for roles that see the cost, as in the table.
    ...(canSeeCost
      ? ([
          { header: 'ارزش واحد (خرید) (تومان)', value: (item) => Number(item.product.costPrice), kind: 'money' },
          { header: 'ارزش کل (تومان)', value: (item) => Number(item.product.costPrice) * item.quantity, kind: 'money' },
        ] satisfies ExportColumn<InventoryItem>[])
      : []),
    { header: 'وضعیت', value: (item) => STATUS_LABEL[stockLevel(item.quantity) as keyof typeof STATUS_LABEL] },
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search className="absolute right-3 top-3 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="جستجو در موجودی (نام کالا یا SKU)..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="pr-9"
          />
        </div>
        <ExportMenu
          title={exportTitle}
          subtitle={searchTerm.trim() ? `جستجو: ${searchTerm.trim()}` : undefined}
          columns={exportColumns}
          rows={filteredInventory}
        />
      </div>

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="text-right">نام کالا</TableHead>
              <TableHead className="text-right">کد (SKU)</TableHead>
              <TableHead className="text-right">موجودی</TableHead>
              {canSeeCost && <TableHead className="text-right">ارزش واحد (خرید)</TableHead>}
              {canSeeCost && <TableHead className="text-right">ارزش کل</TableHead>}
              <TableHead className="text-right">وضعیت</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filteredInventory.length === 0 ? (
              <TableRow>
                <TableCell colSpan={canSeeCost ? 6 : 4} className="text-center py-8 text-muted-foreground">
                  کالایی یافت نشد.
                </TableCell>
              </TableRow>
            ) : (
              filteredInventory.map((item) => (
                <TableRow key={item.productId}>
                  <TableCell className="font-medium">{item.product.name}</TableCell>
                  <TableCell className="text-muted-foreground">{item.product.sku}</TableCell>
                  <TableCell>
                    <span className={`font-bold ${stockLevel(item.quantity) !== 'OK' ? 'text-red-600' : ''}`}>
                      {item.quantity}
                    </span>
                  </TableCell>
                  {canSeeCost && (
                    <TableCell>
                      {new Intl.NumberFormat('fa-IR').format(Number(item.product.costPrice))}
                    </TableCell>
                  )}
                  {canSeeCost && (
                    <TableCell>
                      {new Intl.NumberFormat('fa-IR').format(Number(item.product.costPrice) * item.quantity)}
                    </TableCell>
                  )}
                  <TableCell>
                    {stockLevel(item.quantity) === 'OUT' ? (
                      <Badge variant="destructive">ناموجود</Badge>
                    ) : stockLevel(item.quantity) === 'LOW' ? (
                      <Badge variant="secondary" className="bg-yellow-500 hover:bg-yellow-600 text-white">کم‌موجودی</Badge>
                    ) : (
                      <Badge variant="default" className="bg-green-500 hover:bg-green-600">موجود</Badge>
                    )}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
