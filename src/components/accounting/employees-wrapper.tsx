'use client';

import { useState, useCallback } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { PageHeader } from '@/components/layout/page-header';
import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportColumn } from '@/lib/list-export';
import { EmployeeForm } from './employee-form';
import { EmployeeList, type Employee } from './employee-list';
import { getEmployees } from '@/actions/employee';

interface EmployeesWrapperProps {
  initialEmployees: Employee[];
  /** May add, edit and delete employees (payroll.manage). */
  canManage?: boolean;
}

const fa = (n: number) => new Intl.NumberFormat('fa-IR').format(n);

const exportColumns: ExportColumn<Employee>[] = [
  { header: 'نام', value: (e) => e.name },
  { header: 'سمت', value: (e) => e.position },
  { header: 'کد ملی', value: (e) => e.nationalId },
  { header: 'تلفن', value: (e) => e.phone },
  { header: 'ایمیل', value: (e) => e.email },
  { header: 'آدرس', value: (e) => e.address },
  { header: 'حقوق ماهانه (تومان)', value: (e) => Number(e.salary || 0), kind: 'money' },
  { header: 'تاریخ استخدام', value: (e) => e.hireDate, kind: 'date' },
];

export function EmployeesWrapper({ initialEmployees, canManage = false }: EmployeesWrapperProps) {
  const [employees, setEmployees] = useState(initialEmployees);
  const [adding, setAdding] = useState(false);

  const reload = useCallback(async () => {
    // Fetch updated employees list
    const updatedEmployees = await getEmployees();
    setEmployees(updatedEmployees);
  }, []);

  return (
    <div className="space-y-4">
      <PageHeader
        title="کارمندان"
        description={`${fa(employees.length)} نفر · حقوق، سابقه و اطلاعات تماس`}
        actions={
          <>
            <ExportMenu title="کارمندان" columns={exportColumns} rows={employees} />
            {canManage && (
              <Button onClick={() => setAdding(true)}>
                <Plus className="h-4 w-4" />
                افزودن کارمند
              </Button>
            )}
          </>
        }
      />

      <EmployeeList employees={employees} canManage={canManage} onChanged={reload} />

      {canManage && (
        <Dialog open={adding} onOpenChange={setAdding}>
          <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
            <DialogHeader>
              <DialogTitle>تعریف کارمند جدید</DialogTitle>
            </DialogHeader>
            <EmployeeForm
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
