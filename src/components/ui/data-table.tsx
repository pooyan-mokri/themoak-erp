'use client';

import { useState, useMemo } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Search, ChevronLeft, ChevronRight, ArrowUpDown, ArrowUp, ArrowDown } from 'lucide-react';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ExportMenu } from '@/components/ui/export-menu';
import type { ExportCell, ExportColumn } from '@/lib/list-export';

export type SortConfig<T> = {
  key: keyof T;
  direction: 'asc' | 'desc';
};

export type FilterConfig<T> = {
  key: keyof T;
  value: string;
};

export interface DataTableColumn<T> {
  key: keyof T | string;
  label: string;
  sortable?: boolean;
  render?: (item: T) => React.ReactNode;
  className?: string;
  /** The cell in an export; by default the item's value at `key`. */
  exportValue?: (item: T) => ExportCell;
  exportKind?: ExportColumn<T>['kind'];
  /** The column's header in an export, when it should say more than `label` (e.g. its unit). */
  exportLabel?: string;
  /** Leave the column out of exports (actions, icons). */
  noExport?: boolean;
}

export interface DataTableProps<T> {
  data: T[];
  columns: DataTableColumn<T>[];
  searchable?: boolean;
  searchPlaceholder?: string;
  searchKeys?: (keyof T)[];
  filterable?: boolean;
  filters?: Array<{
    key: keyof T;
    label: string;
    options: Array<{ value: string; label: string }>;
  }>;
  defaultSort?: SortConfig<T>;
  pageSize?: number;
  emptyMessage?: string;
  /** With a title, an «خروجی» menu exports every row the search and filters leave. */
  exportTitle?: string;
}

export function DataTable<T extends Record<string, any>>({
  data,
  columns,
  searchable = true,
  searchPlaceholder = 'جستجو...',
  searchKeys,
  filterable = false,
  filters = [],
  defaultSort,
  pageSize = 10,
  emptyMessage = 'هیچ آیتمی یافت نشد.',
  exportTitle,
}: DataTableProps<T>) {
  const [searchTerm, setSearchTerm] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [sortConfig, setSortConfig] = useState<SortConfig<T> | undefined>(defaultSort || undefined);
  const [activeFilters, setActiveFilters] = useState<Record<string, string>>({});

  // Filter data
  const filteredData = useMemo(() => {
    let result = [...data];

    // Apply search
    if (searchable && searchTerm) {
      const keysToSearch = searchKeys || columns.map((col) => col.key as keyof T);
      result = result.filter((item) =>
        keysToSearch.some((key) => {
          const value = item[key];
          if (value === null || value === undefined) return false;
          
          // Handle nested objects (e.g., customer.name)
          if (typeof value === 'object' && value !== null) {
            // Try to get name property if it exists
            if ('name' in value) {
              return String(value.name).toLowerCase().includes(searchTerm.toLowerCase());
            }
            // Try to stringify the object
            return JSON.stringify(value).toLowerCase().includes(searchTerm.toLowerCase());
          }
          
          return String(value).toLowerCase().includes(searchTerm.toLowerCase());
        })
      );
    }

    // Apply filters
    if (filterable && filters.length > 0) {
      filters.forEach((filter) => {
        const filterValue = activeFilters[filter.key as string];
        if (filterValue && filterValue !== 'all') {
          result = result.filter((item) => {
            const value = item[filter.key];
            return String(value) === filterValue;
          });
        }
      });
    }

    return result;
  }, [data, searchTerm, activeFilters, searchable, searchKeys, columns, filterable, filters]);

  // Sort data
  const sortedData = useMemo(() => {
    if (!sortConfig) return filteredData;

    return [...filteredData].sort((a, b) => {
      const aValue = a[sortConfig.key];
      const bValue = b[sortConfig.key];

      if (aValue === null || aValue === undefined) return 1;
      if (bValue === null || bValue === undefined) return -1;

      // Handle Date objects - convert to timestamp for proper sorting
      // Use type assertion for instanceof check since TypeScript can't narrow generic types
      const aIsDate = typeof aValue === 'object' && aValue !== null && (aValue as any) instanceof Date;
      const bIsDate = typeof bValue === 'object' && bValue !== null && (bValue as any) instanceof Date;
      if (aIsDate && bIsDate) {
        const aTime = (aValue as Date).getTime();
        const bTime = (bValue as Date).getTime();
        return sortConfig.direction === 'asc' ? aTime - bTime : bTime - aTime;
      }

      // Handle string dates that can be converted to Date
      if (typeof aValue === 'string' && typeof bValue === 'string') {
        const aDate = new Date(aValue);
        const bDate = new Date(bValue);
        // Check if both are valid dates
        if (!isNaN(aDate.getTime()) && !isNaN(bDate.getTime())) {
          return sortConfig.direction === 'asc' 
            ? aDate.getTime() - bDate.getTime() 
            : bDate.getTime() - aDate.getTime();
        }
      }

      if (typeof aValue === 'number' && typeof bValue === 'number') {
        return sortConfig.direction === 'asc' ? aValue - bValue : bValue - aValue;
      }

      const aStr = String(aValue).toLowerCase();
      const bStr = String(bValue).toLowerCase();

      if (sortConfig.direction === 'asc') {
        return aStr.localeCompare(bStr, 'fa');
      } else {
        return bStr.localeCompare(aStr, 'fa');
      }
    });
  }, [filteredData, sortConfig]);

  // Paginate data
  const paginatedData = useMemo(() => {
    const startIndex = (currentPage - 1) * pageSize;
    const endIndex = startIndex + pageSize;
    return sortedData.slice(startIndex, endIndex);
  }, [sortedData, currentPage, pageSize]);

  const totalPages = Math.ceil(sortedData.length / pageSize);

  const handleSort = (key: keyof T) => {
    if (sortConfig?.key === key) {
      setSortConfig({
        key,
        direction: sortConfig.direction === 'asc' ? 'desc' : 'asc',
      });
    } else {
      setSortConfig({ key, direction: 'asc' });
    }
  };

  const handleFilterChange = (key: string, value: string) => {
    setActiveFilters((prev) => ({
      ...prev,
      [key]: value,
    }));
    setCurrentPage(1); // Reset to first page when filter changes
  };

  const handleSearchChange = (value: string) => {
    setSearchTerm(value);
    setCurrentPage(1); // Reset to first page when search changes
  };

  const getSortIcon = (key: keyof T) => {
    if (sortConfig?.key !== key) {
      return <ArrowUpDown className="h-4 w-4 text-muted-foreground" />;
    }
    return sortConfig.direction === 'asc' ? (
      <ArrowUp className="h-4 w-4" />
    ) : (
      <ArrowDown className="h-4 w-4" />
    );
  };

  return (
    <div className="space-y-4">
      {/* Search and Filters */}
      <div className="flex flex-col sm:flex-row gap-4">
        {searchable && (
          <div className="relative flex-1">
            <Search className="absolute right-3 top-3 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder={searchPlaceholder}
              value={searchTerm}
              onChange={(e) => handleSearchChange(e.target.value)}
              className="pr-9"
            />
          </div>
        )}

        {filterable && filters.length > 0 && (
          <div className="flex gap-2 flex-wrap">
            {filters.map((filter) => (
              <Select
                key={filter.key as string}
                value={activeFilters[filter.key as string] || 'all'}
                onValueChange={(value) => handleFilterChange(filter.key as string, value)}
              >
                <SelectTrigger className="w-[180px]">
                  <SelectValue placeholder={filter.label} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">همه {filter.label}</SelectItem>
                  {filter.options.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ))}
          </div>
        )}
      </div>

      {/* Results count */}
      {exportTitle && (
        <div className="flex justify-end -mt-2">
          <ExportMenu
            title={exportTitle}
            rows={sortedData}
            columns={columns
              .filter((column) => !column.noExport && column.label)
              .map((column) => ({
                header: column.exportLabel ?? column.label,
                kind: column.exportKind,
                value: (item: T) => {
                  if (column.exportValue) return column.exportValue(item);
                  const value = item[column.key as keyof T] as unknown;
                  if (value && typeof value === 'object' && !(value instanceof Date)) {
                    return 'name' in value ? String((value as { name: unknown }).name ?? '') : '';
                  }
                  return value as ExportCell;
                },
              }))}
          />
        </div>
      )}
      <div className="text-sm text-muted-foreground">
        نمایش {(paginatedData.length > 0 ? (currentPage - 1) * pageSize + 1 : 0).toLocaleString('fa-IR')} تا{' '}
        {Math.min(currentPage * pageSize, sortedData.length).toLocaleString('fa-IR')} از {sortedData.length.toLocaleString('fa-IR')} آیتم
      </div>

      {/* Table */}
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              {columns.map((column) => (
                <TableHead
                  key={String(column.key)}
                  className={column.className || 'text-right'}
                >
                  {column.sortable !== false ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-8 -mr-2"
                      onClick={() => handleSort(column.key as keyof T)}
                    >
                      {column.label}
                      <span className="mr-2">{getSortIcon(column.key as keyof T)}</span>
                    </Button>
                  ) : (
                    column.label
                  )}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {paginatedData.length === 0 ? (
              <TableRow>
                <TableCell colSpan={columns.length} className="text-center h-24 text-muted-foreground">
                  {emptyMessage}
                </TableCell>
              </TableRow>
            ) : (
              paginatedData.map((item, index) => (
                <TableRow key={index}>
                  {columns.map((column) => (
                    <TableCell key={String(column.key)} className={column.className || 'text-right'}>
                      {column.render ? column.render(item) : String(item[column.key] || '-')}
                    </TableCell>
                  ))}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between">
          <div className="text-sm text-muted-foreground">
            صفحه {currentPage.toLocaleString('fa-IR')} از {totalPages.toLocaleString('fa-IR')}
          </div>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setCurrentPage((prev) => Math.max(1, prev - 1))}
              disabled={currentPage === 1}
            >
              <ChevronRight className="h-4 w-4 ml-1" />
              قبلی
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setCurrentPage((prev) => Math.min(totalPages, prev + 1))}
              disabled={currentPage === totalPages}
            >
              بعدی
              <ChevronLeft className="h-4 w-4 mr-1" />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

