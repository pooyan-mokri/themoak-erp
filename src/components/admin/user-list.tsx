
'use client';

import { deleteUser, setUserActive, updateUserRole } from '@/actions/user';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Role } from '@prisma/client';
import { ROLES, ROLE_LABELS } from '@/lib/permissions';
import { MoreHorizontal, Trash } from 'lucide-react';
import { toast } from 'sonner';

import { formatJalaliDate } from '@/lib/date-utils';
import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportColumn } from '@/lib/list-export';

interface UserListProps {
  users: any[];
}

export function UserList({ users }: UserListProps) {
  const handleRoleChange = async (userId: string, newRole: Role) => {
    const result = await updateUserRole(userId, newRole);
    if (!result.success) toast.error(result.message);
  };

  const handleActive = async (userId: string, active: boolean) => {
    const result = await setUserActive(userId, active);
    if (!result.success) toast.error(result.message);
  };

  const handleDelete = async (userId: string) => {
    if (confirm('آیا از حذف این کاربر اطمینان دارید؟')) {
      const result = await deleteUser(userId);
      if (!result.success) toast.error(result.message);
    }
  };

  const exportColumns: ExportColumn<any>[] = [
    { header: 'نام', value: (user) => user.name },
    { header: 'ایمیل', value: (user) => user.email },
    {
      header: 'نقش',
      value: (user) => `${ROLE_LABELS[user.role as Role] ?? user.role}${user.isActive ? '' : ' (غیرفعال)'}`,
    },
    { header: 'تاریخ عضویت', value: (user) => user.createdAt, kind: 'date' },
  ];

  return (
    <div className="space-y-2">
      <div className="flex justify-end">
        <ExportMenu title="مدیریت کاربران" columns={exportColumns} rows={users} />
      </div>
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="text-right">نام</TableHead>
              <TableHead className="text-right">ایمیل</TableHead>
              <TableHead className="text-right">نقش</TableHead>
              <TableHead className="text-right">تاریخ عضویت</TableHead>
              <TableHead className="text-right">عملیات</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.map((user) => (
              <TableRow key={user.id}>
                <TableCell className="font-medium">{user.name}</TableCell>
                <TableCell>{user.email}</TableCell>
                <TableCell>
                  <Badge variant="outline">{ROLE_LABELS[user.role as Role] ?? user.role}</Badge>
                  {!user.isActive && <Badge variant="outline" className="mr-1 bg-gray-100 text-gray-600">غیرفعال</Badge>}
                </TableCell>
                <TableCell>
                  {formatJalaliDate(user.createdAt)}
                </TableCell>
                <TableCell>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" className="h-8 w-8 p-0">
                        <span className="sr-only">باز کردن منو</span>
                        <MoreHorizontal className="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {ROLES.map((value) => (
                        <DropdownMenuItem key={value} onClick={() => handleRoleChange(user.id, value)}>
                          تغییر به {ROLE_LABELS[value]}
                        </DropdownMenuItem>
                      ))}
                      <DropdownMenuItem onClick={() => handleActive(user.id, !user.isActive)}>
                        {user.isActive ? 'غیرفعال کردن' : 'فعال کردن'}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => handleDelete(user.id)}
                        className="text-red-600"
                      >
                        <Trash className="mr-2 h-4 w-4" />
                        حذف کاربر
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
