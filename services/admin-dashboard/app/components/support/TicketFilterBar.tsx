// app/components/support/TicketFilterBar.tsx
"use client";

import { Search } from "lucide-react";
import type { ProgramSupportTicketPriority, ProgramSupportTicketSort } from "@/src/shared/api-client";
import { Button } from "@/src/ui/button";
import { Input } from "@/src/ui/input";
import { Select } from "@/src/ui/select";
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
      </div>
      <div className="flex items-center gap-1.5">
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
        <Select
          aria-label="Sort"
          className={SELECT_CLASS}
          value={sort}
          onChange={(e) => onChange({ sort: e.target.value as ProgramSupportTicketSort })}
        >
          <option value="recent">Latest activity</option>
          <option value="waiting">Longest waiting</option>
        </Select>
      </div>
    </div>
  );
}
