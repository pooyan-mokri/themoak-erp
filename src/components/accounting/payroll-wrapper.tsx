'use client';

import { useState, useCallback } from 'react';
import Link from 'next/link';
import { HandCoins, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { PageHeader } from '@/components/layout/page-header';
import { PayrollForm } from './payroll-form';
import { PayrollList, type Payroll } from './payroll-list';
import { getPayrolls } from '@/actions/payroll';
import { getSalaryAdvances } from '@/actions/salary-advance';
import type { PendingAdvance } from './payroll-form';

interface PayrollWrapperProps {
  initialPayrolls: Payroll[];
  employees: any[];
  accounts: any[];
  isAdmin?: boolean;
  /** May record payslips and pay them (payroll.manage); the server checks it again. */
  canManage?: boolean;
  /** Salary advances not yet taken off a payslip: the new-payslip form shows what it will take off. */
  openAdvances?: PendingAdvance[];
}

const fa = (n: number) => new Intl.NumberFormat('fa-IR').format(n);

export function PayrollWrapper({
  initialPayrolls,
  employees,
  accounts,
  isAdmin = false,
  canManage = false,
  openAdvances: initialOpenAdvances = [],
}: PayrollWrapperProps) {
  const [payrolls, setPayrolls] = useState(initialPayrolls);
  const [openAdvances, setOpenAdvances] = useState(initialOpenAdvances);
  const [adding, setAdding] = useState(false);

  const reload = useCallback(async () => {
    // The payslips, and the advances still open: a new payslip takes some off.
    const [updatedPayrolls, advances] = await Promise.all([getPayrolls(), getSalaryAdvances()]);
    setPayrolls(updatedPayrolls);
    setOpenAdvances(advances.filter((a) => a.status === 'OPEN'));
  }, []);

  return (
    <div className="space-y-4">
      <PageHeader
        title="حقوق و دستمزد"
        description={`${fa(payrolls.length)} فیش حقوقی · ${fa(employees.length)} کارمند`}
        actions={
          <>
            <Button variant="outline" asChild>
              <Link href="/dashboard/accounting/advances">
                <HandCoins className="h-4 w-4" />
                مساعده‌ها
              </Link>
            </Button>
            {canManage && (
              <Button onClick={() => setAdding(true)}>
                <Plus className="h-4 w-4" />
                فیش حقوقی جدید
              </Button>
            )}
          </>
        }
      />

      <PayrollList
        payrolls={payrolls}
        accounts={accounts}
        isAdmin={isAdmin}
        canManage={canManage}
        employeeCount={employees.length}
        onNew={canManage ? () => setAdding(true) : undefined}
        onChanged={reload}
      />

      {canManage && (
        <Dialog open={adding} onOpenChange={setAdding}>
          <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
            <DialogHeader>
              <DialogTitle>ثبت فیش حقوقی جدید</DialogTitle>
            </DialogHeader>
            <PayrollForm
              employees={employees}
              openAdvances={openAdvances}
              onSuccess={async () => {
                setAdding(false);
                await reload();
              }}
            />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
