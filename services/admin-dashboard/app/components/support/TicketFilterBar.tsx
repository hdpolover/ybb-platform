// app/components/support/TicketFilterBar.tsx
"use client";

import { ArrowUpDown, Search } from "lucide-react";
import type { ProgramSupportTicketPriority, ProgramSupportTicketSort } from "@/src/shared/api-client";
import { cn } from "@/lib/utils";
import { Button } from "@/src/ui/button";
import { Input } from "@/src/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/src/ui/dropdown-menu";
import { Select } from "@/src/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/src/ui/tooltip";
import type { AssigneeOption } from "./TicketProperties";
import { PRIORITY_CONFIG, PRIORITY_OPTIONS } from "./types";

export interface TicketFilterPatch {
  priority?: ProgramSupportTicketPriority | "";
  assignee?: string;
  sort?: ProgramSupportTicketSort;
}

interface TicketFilterBarProps {
  searchInput: string;
  onSearchChange: (value: string) => void;
  priority: ProgramSupportTicketPriority | "";
  assignee: string;
  sort: ProgramSupportTicketSort;
  assignees: AssigneeOption[];
  onChange: (patch: TicketFilterPatch) => void;
  showClear: boolean;
  onClear: () => void;
}

const SELECT_CLASS = "h-8 pl-2 pr-7 text-xs";

const SORT_LABELS: Record<ProgramSupportTicketSort, string> = {
  recent: "Latest activity",
  waiting: "Longest waiting",
};

export function TicketFilterBar({
  searchInput,
  onSearchChange,
  priority,
  assignee,
  sort,
  assignees,
  onChange,
  showClear,
  onClear,
}: TicketFilterBarProps) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
          <Input
            type="search"
            aria-label="Search tickets"
            placeholder="Search tickets..."
            value={searchInput}
            onChange={(e) => onSearchChange(e.target.value)}
            className="h-8 pl-8 text-xs"
          />
        </div>
        {showClear ? (
          <Button type="button" variant="link" size="sm" className="h-auto shrink-0 p-0 text-xs" onClick={onClear}>
            Clear
          </Button>
        ) : null}
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  // Tinted while the list is not in its default order, so a changed sort is visible at a glance
                  className={cn("h-8 w-8 shrink-0", sort !== "recent" && "border-blue-300 bg-blue-50 text-blue-700 hover:bg-blue-100")}
                  aria-label={`Sort: ${SORT_LABELS[sort]}`}
                >
                  <ArrowUpDown className="h-3.5 w-3.5" />
                </Button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent>{`Sort: ${SORT_LABELS[sort]}`}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end">
            <DropdownMenuRadioGroup
              value={sort}
              onValueChange={(value) => onChange({ sort: value as ProgramSupportTicketSort })}
            >
              <DropdownMenuRadioItem value="recent">{SORT_LABELS.recent}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="waiting">{SORT_LABELS.waiting}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Select
          aria-label="Priority"
          className={SELECT_CLASS}
          value={priority}
          onChange={(e) => onChange({ priority: e.target.value as ProgramSupportTicketPriority | "" })}
        >
          <option value="">All priorities</option>
          {PRIORITY_OPTIONS.map((p) => (
            <option key={p} value={p}>
              {PRIORITY_CONFIG[p].label}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Assignee"
          className={SELECT_CLASS}
          value={assignee}
          onChange={(e) => onChange({ assignee: e.target.value })}
        >
          <option value="">Anyone</option>
          <option value="me">Assigned to me</option>
          <option value="unassigned">Unassigned</option>
          {assignees.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </Select>
      </div>
    </div>
  );
}
