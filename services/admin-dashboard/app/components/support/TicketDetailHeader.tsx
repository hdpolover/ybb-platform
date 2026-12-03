// app/components/support/TicketDetailHeader.tsx
"use client";

import Link from "next/link";
import { ArrowLeft, ExternalLink, MoreHorizontal, Pin, Trash2 } from "lucide-react";
import type { ProgramSupportTicketDetail } from "@/src/shared/api-client";
import { Button } from "@/src/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/src/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/src/ui/tooltip";
import { IconTooltipButton } from "./IconTooltipButton";

interface TicketDetailHeaderProps {
  ticket: ProgramSupportTicketDetail;
  /** Deep link to the participant's detail page, when available. */
  participantHref: string | null;
  /** False without support:write: pin and the menu are hidden. */
  canWrite: boolean;
  onTogglePin: () => void;
  onRequestDelete: () => void;
  /** Small screens only: returns to the list. */
  onBack: () => void;
}

export function TicketDetailHeader({
  ticket,
  participantHref,
  canWrite,
  onTogglePin,
  onRequestDelete,
  onBack,
}: TicketDetailHeaderProps) {
  const isPinned = ticket.isPinned ?? false;
  const pinLabel = isPinned ? "Unpin" : "Pin for the team";

  return (
    <div className="space-y-1">
      <Button type="button" variant="ghost" size="sm" onClick={onBack} className="-ml-2 xl:hidden">
        <ArrowLeft className="h-3.5 w-3.5" />
        Back to tickets
      </Button>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 title={ticket.subject} className="line-clamp-2 text-base font-semibold leading-snug text-zinc-900">
            {ticket.subject}
          </h2>
          <div className="mt-0.5 flex min-w-0 items-center gap-2 whitespace-nowrap text-xs text-zinc-500">
            <span className="shrink-0 font-mono text-[11px] text-zinc-400">{ticket.ticketNumber}</span>
            {ticket.participant ? (
              <>
                <span className="min-w-0 truncate" title={ticket.participant.fullName}>{ticket.participant.fullName}</span>
                <span className="min-w-0 truncate text-zinc-400" title={ticket.participant.email}>{ticket.participant.email}</span>
                {participantHref ? (
                  <Link
                    href={participantHref}
                    className="inline-flex shrink-0 items-center gap-1 rounded text-blue-600 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                  >
                    View participant
                    <ExternalLink className="h-3 w-3" />
                  </Link>
                ) : null}
              </>
            ) : (
              <span className="text-zinc-400">No participant linked</span>
            )}
          </div>
        </div>

        {canWrite ? (
          <div className="flex shrink-0 items-center gap-0.5">
            <IconTooltipButton label={pinLabel} aria-pressed={isPinned} onClick={onTogglePin}>
              <Pin className={isPinned ? "h-4 w-4 fill-current text-blue-600" : "h-4 w-4"} />
            </IconTooltipButton>
            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" variant="ghost" size="icon" aria-label="More actions">
                      <MoreHorizontal className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent>More actions</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onSelect={onRequestDelete}
                  className="text-red-600 focus:bg-red-50 focus:text-red-700"
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  Delete ticket
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : null}
      </div>
    </div>
  );
}
