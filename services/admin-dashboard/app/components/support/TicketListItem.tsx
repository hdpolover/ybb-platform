// app/components/support/TicketListItem.tsx
"use client";

import { useState } from "react";
import { Pin } from "lucide-react";
import type { ProgramSupportTicketSummary } from "@/src/shared/api-client";
import { Badge } from "@/src/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/src/ui/tooltip";
import { cn, initials } from "@/lib/utils";
import { STATUS_CONFIG, PRIORITY_CONFIG, timeAgo } from "./types";

const STALE_MS = 3 * 24 * 60 * 60 * 1000;

interface TicketListItemProps {
  ticket: ProgramSupportTicketSummary;
  isSelected: boolean;
  /** Status is already the tab filter everywhere except All, so the badge only shows there. */
  showStatus: boolean;
  onSelect: (ticketId: string) => void;
}

export function TicketListItem({ ticket, isSelected, showStatus, onSelect }: TicketListItemProps) {
  const awaitingReply = ticket.awaitingReply ?? false;
  const isPinned = ticket.isPinned ?? false;
  const lastMessage = ticket.lastMessage ?? null;
  const assignee = ticket.assignee ?? null;
  // Fixed at mount: staleness is measured in days, so it never needs to tick.
  const [now] = useState(() => Date.now());
  // Open means support has not replied since lastMessageAt; ticket age would flag a just-reopened old ticket.
  const isStale =
    ticket.status === "open" && now - new Date(ticket.lastMessageAt).getTime() > STALE_MS;
  const showPriority = ticket.priority === "high" || ticket.priority === "urgent";
  const hasMeta = showStatus || showPriority || assignee !== null;

  return (
    <button
      type="button"
      onClick={() => onSelect(ticket.id)}
      aria-current={isSelected ? "true" : undefined}
      className={cn(
        "block w-full border-b border-l-4 border-b-zinc-100 px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600",
        isSelected
          ? "border-l-blue-600 bg-blue-50"
          : cn("bg-white hover:bg-zinc-50", isStale ? "border-l-amber-400" : "border-l-transparent"),
      )}
    >
      <div className="flex items-center gap-2">
        {awaitingReply ? (
          <span className="h-2 w-2 shrink-0 rounded-full bg-blue-600">
            <span className="sr-only">Awaiting reply</span>
          </span>
        ) : null}
        <p
          className={cn(
            "min-w-0 flex-1 truncate text-sm text-zinc-900",
            awaitingReply ? "font-semibold" : "font-medium",
          )}
        >
          {ticket.subject}
        </p>
        <span className="flex shrink-0 items-center gap-1 text-[11px] text-zinc-400">
          {isPinned ? <Pin aria-label="Pinned" role="img" className="h-3 w-3 fill-current" /> : null}
          {timeAgo(ticket.lastMessageAt)}
        </span>
      </div>
      <p className="mt-0.5 flex items-baseline gap-2 text-xs text-zinc-600">
        <span className="truncate">{ticket.participant?.fullName ?? "Unknown participant"}</span>
        <span className="shrink-0 font-mono text-[10px] text-zinc-400">{ticket.ticketNumber}</span>
      </p>
      {lastMessage ? (
        <p className="mt-0.5 truncate text-xs text-zinc-500">
          {lastMessage.isFromAdmin ? "Support: " : ""}
          {lastMessage.preview}
        </p>
      ) : null}
      {hasMeta ? (
        <div className="mt-1.5 flex items-center gap-1.5">
          {showStatus ? (
            <Badge variant={STATUS_CONFIG[ticket.status].badgeVariant} className="px-1.5 py-0 text-[10px]">
              {STATUS_CONFIG[ticket.status].label}
            </Badge>
          ) : null}
          {showPriority ? (
            <Badge variant={PRIORITY_CONFIG[ticket.priority].badgeVariant} className="px-1.5 py-0 text-[10px]">
              {PRIORITY_CONFIG[ticket.priority].label}
            </Badge>
          ) : null}
          {assignee ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  role="img"
                  aria-label={`Assigned to ${assignee.name ?? "an admin"}`}
                  className="ml-auto flex h-5 w-5 items-center justify-center rounded-full bg-zinc-200 text-[9px] font-semibold text-zinc-700"
                >
                  {initials(assignee.name ?? "?") || "?"}
                </span>
              </TooltipTrigger>
              <TooltipContent>{assignee.name ?? "Assigned admin"}</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      ) : null}
    </button>
  );
}
