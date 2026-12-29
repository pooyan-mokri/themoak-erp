'use client';

import { useState } from 'react';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ShareholderWithdrawalForm } from './shareholder-withdrawal-form';
import { formatJalaliDate } from '@/lib/date-utils';
import { DollarSign } from 'lucide-react';
import { profitPeriods } from '@/lib/profit-periods';
import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportColumn } from '@/lib/list-export';

interface ShareholderProfit {
  id: string;
  shareholder: {
    id: string;
    name: string;
    percentage: number;
  };
  amount: number;
  withdrawn: number;
  available: number;
  /** The company's net profit for the whole period; null on periods calculated before it was kept. */
  periodNetProfit?: number | null;
  description?: string;
  periodStart: Date;
  periodEnd: Date;
  withdrawals: any[];
}

interface ShareholderProfitListProps {
  profits: ShareholderProfit[];
  accounts: any[];
}

export function ShareholderProfitList({ profits: initialProfits, accounts }: ShareholderProfitListProps) {
  const [profits] = useState(initialProfits);
  const [withdrawalDialogOpen, setWithdrawalDialogOpen] = useState(false);
  const [selectedProfit, setSelectedProfit] = useState<ShareholderProfit | undefined>(undefined);

  const handleWithdraw = (profit: ShareholderProfit) => {
    setSelectedProfit(profit);
    setWithdrawalDialogOpen(true);
  };

  const handleWithdrawalSuccess = () => {
    setWithdrawalDialogOpen(false);
    setSelectedProfit(undefined);
    window.location.reload();
  };

  const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat('fa-IR').format(Math.round(amount)) + ' تومان';
  };

  const exportColumns: ExportColumn<ShareholderProfit>[] = [
    { header: 'صاحب سهام', value: (p) => p.shareholder.name },
    { header: 'سهم (٪)', value: (p) => Number(p.shareholder.percentage), kind: 'number' },
    { header: 'مبلغ کل (تومان)', value: (p) => Math.round(p.amount), kind: 'money' },
    { header: 'برداشت شده (تومان)', value: (p) => Math.round(p.withdrawn), kind: 'money' },
    { header: 'قابل برداشت (تومان)', value: (p) => Math.round(p.available), kind: 'money' },
    { header: 'از تاریخ', value: (p) => p.periodStart, kind: 'date' },
    { header: 'تا تاریخ', value: (p) => p.periodEnd, kind: 'date' },
    { header: 'توضیحات', value: (p) => p.description },
  ];

  return (
    <>
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
          <CardTitle>لیست سودهای قابل برداشت</CardTitle>
          <ExportMenu title="سود سهامداران" columns={exportColumns} rows={profits} />
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>صاحب سهام</TableHead>
                  <TableHead>مبلغ کل</TableHead>
                  <TableHead>برداشت شده</TableHead>
                  <TableHead>قابل برداشت</TableHead>
                  <TableHead>دوره</TableHead>
                  <TableHead className="text-end">عملیات</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {profits.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center text-muted-foreground">
                      هیچ سودی ثبت نشده است
                    </TableCell>
                  </TableRow>
                ) : (
                  profits.map((profit) => (
                    <TableRow key={profit.id}>
                      <TableCell className="font-medium">
                        {profit.shareholder.name} ({Number(profit.shareholder.percentage).toFixed(2)}%)
                      </TableCell>
                      <TableCell className="tabular-nums">{formatCurrency(profit.amount)}</TableCell>
                      <TableCell className="tabular-nums">{formatCurrency(profit.withdrawn)}</TableCell>
                      <TableCell className="font-medium tabular-nums">{formatCurrency(profit.available)}</TableCell>
                      <TableCell>
                        {formatJalaliDate(profit.periodStart)} - {formatJalaliDate(profit.periodEnd)}
                      </TableCell>
                      <TableCell>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => handleWithdraw(profit)}
                          disabled={profit.available <= 0}
                        >
                          <DollarSign className="h-4 w-4" />
                          برداشت
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
          {/* Each shareholder gets exactly their share; what the shares do not cover stays with the company. */}
          {profits.length > 0 && (
            <div className="overflow-x-auto mt-6">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>دوره</TableHead>
                    <TableHead>سود خالص دوره</TableHead>
                    <TableHead>تقسیم‌شده</TableHead>
                    <TableHead>تقسیم‌نشده</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {profitPeriods(profits).map((period) => (
                    <TableRow key={`${String(period.periodStart)}-${String(period.periodEnd)}`}>
                      <TableCell>
                        {formatJalaliDate(period.periodStart)} - {formatJalaliDate(period.periodEnd)}
                      </TableCell>
                      <TableCell>{formatCurrency(period.netProfit)}</TableCell>
                      <TableCell>{formatCurrency(period.distributed)}</TableCell>
                      <TableCell>{formatCurrency(period.undistributed)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {selectedProfit && (
        <Dialog open={withdrawalDialogOpen} onOpenChange={setWithdrawalDialogOpen}>
          <DialogContent className="max-w-2xl">
            <DialogHeader>
              <DialogTitle>
                برداشت سود - {selectedProfit.shareholder.name}
              </DialogTitle>
            </DialogHeader>
            <ShareholderWithdrawalForm
              profit={selectedProfit}
              accounts={accounts}
              onSuccess={handleWithdrawalSuccess}
            />
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

