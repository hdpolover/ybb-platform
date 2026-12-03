// app/components/support/TicketList.tsx
"use client";

import { Inbox } from "lucide-react";
import type { ProgramSupportTicketStatus, ProgramSupportTicketSummary } from "@/src/shared/api-client";
import { EmptyState } from "@/src/admin/empty-state";
import { Skeleton } from "@/src/ui/skeleton";
import { TicketListItem } from "./TicketListItem";

interface TicketListProps {
  tickets: ProgramSupportTicketSummary[];
  isLoading: boolean;
  error: string | null;
  selectedId: string | null;
  activeStatus: ProgramSupportTicketStatus | "";
  /** True when search, status, priority or assignee narrows the list. */
  isFiltered: boolean;
  onSelect: (ticketId: string) => void;
  onClearFilters: () => void;
}

const SKELETON_ROWS = 6;

/** The scrolling region of the left pane. */
export function TicketList({
  tickets,
  isLoading,
  error,
  selectedId,
  activeStatus,
  isFiltered,
  onSelect,
  onClearFilters,
}: TicketListProps) {
  let content: React.ReactNode;
  if (isLoading) {
    content = Array.from({ length: SKELETON_ROWS }).map((_, i) => (
      <div key={i} className="space-y-2 border-b border-zinc-100 px-3 py-3">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
        <Skeleton className="h-3 w-5/6" />
      </div>
    ));
  } else if (error) {
    content = <EmptyState icon={Inbox} title="Could not load tickets" description={error} className="py-12" />;
  } else if (tickets.length === 0) {
    content = isFiltered ? (
      <EmptyState
        icon={Inbox}
        title="No tickets match these filters"
        description="Try a different status, or clear the filters."
        action={{ label: "Clear filters", onClick: onClearFilters }}
        className="py-12"
      />
    ) : (
      <EmptyState
        icon={Inbox}
        title="No support tickets yet"
        description="Tickets that participants open will show up here."
        className="py-12"
      />
    );
  } else {
    content = tickets.map((ticket) => (
      <TicketListItem
        key={ticket.id}
        ticket={ticket}
        isSelected={selectedId === ticket.id}
        showStatus={activeStatus === ""}
        onSelect={onSelect}
      />
    ));
  }

  return <div className="relative min-h-0 flex-1 overflow-y-auto border-t border-zinc-200">{content}</div>;
}
