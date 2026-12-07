'use server';

import { prisma } from '@/lib/prisma';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { ActionState, ActionResult } from '@/lib/types';
import { checkPermission, requirePermission } from '@/lib/access';
import { userMessage } from '@/lib/action-error';
import { toLatinDigits } from '@/lib/digits';

// --- Schemas ---

const EmployeeSchema = z.object({
  name: z.string().min(1, 'نام کارمند الزامی است'),
  nationalId: z.string().optional(),
  phone: z.string().optional(),
  email: z.string().email('ایمیل نامعتبر است').optional().or(z.literal('')),
  address: z.string().optional(),
  position: z.string().optional(),
  hireDate: z.string().optional(),
  salary: z.coerce.number().min(0, 'حقوق باید بیشتر از صفر باشد'),
});

// --- Actions ---

export async function createEmployee(prevState: ActionState, formData: FormData): Promise<ActionResult> {
  const denied = await checkPermission('payroll.manage');
  if (denied) return denied;

  const validatedFields = EmployeeSchema.safeParse({
    name: formData.get('name'),
    // Latin digits, so a national id typed on a Persian keyboard is still the
    // same id to the uniqueness check, and a salary is a number (src/lib/digits.ts).
    nationalId: toLatinDigits(formData.get('nationalId'))?.toString().trim() || undefined,
    phone: toLatinDigits(formData.get('phone')) || undefined,
    email: formData.get('email') || undefined,
    address: formData.get('address') || undefined,
    position: formData.get('position') || undefined,
    hireDate: formData.get('hireDate') || undefined,
    salary: toLatinDigits(formData.get('salary')),
  });

  if (!validatedFields.success) {
    return {
      errors: validatedFields.error.flatten().fieldErrors,
      message: 'لطفا فیلدهای الزامی را پر کنید.',
      success: false,
    };
  }

  const { name, nationalId, phone, email, address, position, hireDate, salary } = validatedFields.data;

  try {
    // Check if nationalId is unique
    if (nationalId) {
      const existingEmployee = await prisma.employee.findUnique({
        where: { nationalId },
      });

      if (existingEmployee) {
        return {
          errors: { nationalId: ['این کد ملی قبلاً ثبت شده است.'] },
          message: 'این کد ملی قبلاً ثبت شده است.',
          success: false,
        };
      }
    }

    // Check if email is unique
    if (email) {
      const existingEmployee = await prisma.employee.findFirst({
        where: { email },
      });

      if (existingEmployee) {
        return {
          errors: { email: ['این ایمیل قبلاً ثبت شده است.'] },
          message: 'این ایمیل قبلاً ثبت شده است.',
          success: false,
        };
      }
    }

    await prisma.employee.create({
      data: {
        name,
        nationalId: nationalId || undefined,
        phone: phone || undefined,
        email: email || undefined,
        address: address || undefined,
        position: position || undefined,
        hireDate: hireDate ? new Date(hireDate) : undefined,
        salary: new Prisma.Decimal(salary),
      },
    });

    revalidatePath('/dashboard/accounting/employees');
    return { message: 'کارمند با موفقیت ثبت شد.', success: true };
  } catch (error: unknown) {
    console.error('Error creating employee:', error);
    return {
      message: userMessage(error, 'خطا در ثبت کارمند.'),
      success: false,
    };
  }
}

export async function updateEmployee(id: string, prevState: ActionState, formData: FormData): Promise<ActionResult> {
  const denied = await checkPermission('payroll.manage');
  if (denied) return denied;

  const validatedFields = EmployeeSchema.safeParse({
    name: formData.get('name'),
    // Latin digits, so a national id typed on a Persian keyboard is still the
    // same id to the uniqueness check, and a salary is a number (src/lib/digits.ts).
    nationalId: toLatinDigits(formData.get('nationalId'))?.toString().trim() || undefined,
    phone: toLatinDigits(formData.get('phone')) || undefined,
    email: formData.get('email') || undefined,
    address: formData.get('address') || undefined,
    position: formData.get('position') || undefined,
    hireDate: formData.get('hireDate') || undefined,
    salary: toLatinDigits(formData.get('salary')),
  });

  if (!validatedFields.success) {
    return {
      errors: validatedFields.error.flatten().fieldErrors,
      message: 'لطفا فیلدهای الزامی را پر کنید.',
      success: false,
    };
  }

  const { name, nationalId, phone, email, address, position, hireDate, salary } = validatedFields.data;

  try {
    // Check if nationalId is unique (excluding current employee)
    if (nationalId) {
      const existingEmployee = await prisma.employee.findUnique({
        where: { nationalId },
      });

      if (existingEmployee && existingEmployee.id !== id) {
        return {
          errors: { nationalId: ['این کد ملی قبلاً ثبت شده است.'] },
          message: 'این کد ملی قبلاً ثبت شده است.',
          success: false,
        };
      }
    }

    // Check if email is unique (excluding current employee)
    if (email) {
      const existingEmployee = await prisma.employee.findFirst({
        where: { 
          email,
          NOT: { id },
        },
      });

      if (existingEmployee) {
        return {
          errors: { email: ['این ایمیل قبلاً ثبت شده است.'] },
          message: 'این ایمیل قبلاً ثبت شده است.',
          success: false,
        };
      }
    }

    await prisma.employee.update({
      where: { id },
      data: {
        name,
        nationalId: nationalId || undefined,
        phone: phone || undefined,
        email: email || undefined,
        address: address || undefined,
        position: position || undefined,
        hireDate: hireDate ? new Date(hireDate) : undefined,
        salary: new Prisma.Decimal(salary),
      },
    });

    revalidatePath('/dashboard/accounting/employees');
    return { message: 'کارمند با موفقیت به‌روزرسانی شد.', success: true };
  } catch (error: unknown) {
    console.error('Error updating employee:', error);
    return {
      message: userMessage(error, 'خطا در به‌روزرسانی کارمند.'),
      success: false,
    };
  }
}

export async function deleteEmployee(id: string) {
  const denied = await checkPermission('payroll.manage');
  if (denied) return denied;

  try {
    // Check if employee has loans
    const loans = await prisma.loan.findMany({
      where: { employeeId: id },
    });

    if (loans.length > 0) {
      return {
        success: false,
        message: 'این کارمند قرض دارد و نمی‌تواند حذف شود.',
      };
    }

    // Payslips go with the employee (onDelete: Cascade), and with them the
    // record of what was paid, while the money rows stay; an out-of-pocket
    // expense would make the delete fail with a database error.
    const [payrolls, transactions, advances] = await Promise.all([
      prisma.payroll.count({ where: { employeeId: id } }),
      prisma.transaction.count({ where: { employeeId: id } }),
      prisma.salaryAdvance.count({ where: { employeeId: id } }),
    ]);
    if (payrolls > 0 || transactions > 0 || advances > 0) {
      return {
        success: false,
        message: 'این کارمند فیش حقوقی، مساعده یا تراکنش ثبت‌شده دارد و نمی‌تواند حذف شود.',
      };
    }

    await prisma.employee.delete({
      where: { id },
    });

    revalidatePath('/dashboard/accounting/employees');
    return { success: true, message: 'کارمند با موفقیت حذف شد.' };
  } catch (error: unknown) {
    console.error('Error deleting employee:', error);
    return {
      success: false,
      message: userMessage(error, 'خطا در حذف کارمند.'),
    };
  }
}

export async function getEmployees() {
  await requirePermission('payroll.view');
  try {
    const employees = await prisma.employee.findMany({
      orderBy: { createdAt: 'desc' },
    });

    return employees.map((e: any) => ({
      ...e,
      salary: Number(e.salary),
      userId: e.userId ?? undefined,
      nationalId: e.nationalId ?? undefined,
      phone: e.phone ?? undefined,
      email: e.email ?? undefined,
      address: e.address ?? undefined,
      position: e.position ?? undefined,
      hireDate: e.hireDate ?? undefined,
    }));
  } catch (error) {
    console.error('Error fetching employees:', error);
    return [];
  }
}

export async function getEmployeeById(id: string) {
  await requirePermission('payroll.view');
  try {
    const employee = await prisma.employee.findUnique({
      where: { id },
    });

    if (!employee) return undefined;

    return {
      ...employee,
      salary: Number(employee.salary),
      userId: employee.userId ?? undefined,
      nationalId: employee.nationalId ?? undefined,
      phone: employee.phone ?? undefined,
      email: employee.email ?? undefined,
      address: employee.address ?? undefined,
      position: employee.position ?? undefined,
      hireDate: employee.hireDate ?? undefined,
    };
  } catch (error) {
    console.error('Error fetching employee:', error);
    return undefined;
  }
}

