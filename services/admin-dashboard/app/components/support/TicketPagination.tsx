// app/components/support/TicketPagination.tsx
"use client";

import { Button } from "@/src/ui/button";

interface TicketPaginationProps {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
}

export function TicketPagination({ page, pageSize, total, onPageChange }: TicketPaginationProps) {
  if (total === 0) return null;
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);
  const lastPage = Math.ceil(total / pageSize);

  return (
    <div className="flex shrink-0 items-center justify-between border-t border-zinc-200 px-3 py-2">
      <span className="text-xs tabular-nums text-zinc-500">
        {from}-{to} of {total}
      </span>
      <div className="flex gap-1.5">
        <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => onPageChange(page - 1)}>
          Previous
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={page >= lastPage} onClick={() => onPageChange(page + 1)}>
          Next
        </Button>
      </div>
    </div>
  );
}
