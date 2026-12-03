// app/components/support/TicketStatusTabs.tsx
"use client";

import type { ProgramSupportTicketCounts, ProgramSupportTicketStatus } from "@/src/shared/api-client";
import { Tabs, TabsList, TabsTrigger } from "@/src/ui/tabs";
import { STATUS_CONFIG, STATUS_OPTIONS } from "./types";

interface TicketStatusTabsProps {
  /** Null when /counts failed: tabs render without numbers. */
  counts: ProgramSupportTicketCounts | null;
  activeStatus: ProgramSupportTicketStatus | "";
  onStatusChange: (status: ProgramSupportTicketStatus | "") => void;
}

const TABS = [
  { value: "all", label: "All" },
  ...STATUS_OPTIONS.map((status) => ({ value: status, label: STATUS_CONFIG[status].label })),
] as const;

export function TicketStatusTabs({ counts, activeStatus, onStatusChange }: TicketStatusTabsProps) {
  return (
    <Tabs
      value={activeStatus || "all"}
      onValueChange={(value) => onStatusChange(value === "all" ? "" : (value as ProgramSupportTicketStatus))}
    >
      <TabsList
        aria-label="Filter by status"
        className="h-auto w-full justify-start gap-0.5 overflow-x-auto bg-transparent p-0"
      >
        {TABS.map((tab) => (
          <TabsTrigger
            key={tab.value}
            value={tab.value}
            className="shrink-0 gap-1.5 px-2.5 py-1.5 text-xs data-[state=active]:bg-blue-50 data-[state=active]:text-blue-700 data-[state=active]:shadow-none"
          >
            {tab.label}
            {counts ? <span className="text-[11px] tabular-nums opacity-70">{counts[tab.value]}</span> : null}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}
