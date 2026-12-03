// app/components/support/TicketDetailPane.tsx
"use client";

import { useState } from "react";
import { Inbox } from "lucide-react";
import type {
  ProgramSupportTicketDetail,
  ProgramSupportTicketPriority,
} from "@/src/shared/api-client";
import { EmptyState } from "@/src/admin/empty-state";
import { ConfirmDialog } from "@/src/admin/confirm-dialog";
import { Skeleton } from "@/src/ui/skeleton";
import { ReplyComposer, type ComposerSendInput } from "./ReplyComposer";
import { TicketConversation } from "./TicketConversation";
import { TicketDetailHeader } from "./TicketDetailHeader";
import { TicketProperties, type AssigneeOption, type StatusUpdate } from "./TicketProperties";

interface TicketDetailPaneProps {
  ticket: ProgramSupportTicketDetail | null;
  isLoading: boolean;
  error: string | null;
  hasSelection: boolean;
  assignees: AssigneeOption[];
  adminId: string | undefined;
  canWrite: boolean;
  participantHref: string | null;
  isSavingStatus: boolean;
  onPriorityChange: (priority: ProgramSupportTicketPriority) => void;
  onAssigneeChange: (assigneeId: string | null) => void;
  onTogglePin: () => void;
  onStatusSave: (update: StatusUpdate) => Promise<void>;
  onSend: (input: ComposerSendInput) => Promise<void>;
  /** Throws on failure so the confirm dialog stays open. */
  onDelete: () => Promise<void>;
  onBack: () => void;
}

/** Right pane: fixed header, properties and composer around the one scrolling thread. */
export function TicketDetailPane({
  ticket,
  isLoading,
  error,
  hasSelection,
  assignees,
  adminId,
  canWrite,
  participantHref,
  isSavingStatus,
  onPriorityChange,
  onAssigneeChange,
  onTogglePin,
  onStatusSave,
  onSend,
  onDelete,
  onBack,
}: TicketDetailPaneProps) {
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);

  if (!hasSelection) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <EmptyState
          icon={Inbox}
          title="Select a ticket"
          description="Pick a ticket from the list to read the conversation and reply."
        />
      </div>
    );
  }

  if (!ticket) {
    return (
      <div className="space-y-3 p-4">
        {error ? (
          <EmptyState icon={Inbox} title="Could not load this ticket" description={error} action={{ label: "Back to tickets", onClick: onBack }} />
        ) : (
          <>
            <Skeleton className="h-5 w-1/2" />
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-32 w-full" />
          </>
        )}
        {isLoading ? <span className="sr-only">Loading ticket</span> : null}
      </div>
    );
  }

  const handleConfirmDelete = async () => {
    try {
      await onDelete();
      setIsDeleteOpen(false);
    } catch {
      // The page already toasted; keep the dialog open.
    }
  };

  return (
    <>
      <div className="shrink-0 space-y-3 border-b border-zinc-200 p-4">
        <TicketDetailHeader
          ticket={ticket}
          participantHref={participantHref}
          canWrite={canWrite}
          onTogglePin={onTogglePin}
          onRequestDelete={() => setIsDeleteOpen(true)}
          onBack={onBack}
        />
        <TicketProperties
          ticket={ticket}
          assignees={assignees}
          adminId={adminId}
          canWrite={canWrite}
          isSavingStatus={isSavingStatus}
          onPriorityChange={onPriorityChange}
          onAssigneeChange={onAssigneeChange}
          onStatusSave={onStatusSave}
        />
      </div>
      <TicketConversation ticket={ticket} />
      {canWrite ? (
        <div className="shrink-0 border-t border-zinc-200 bg-white p-3">
          <ReplyComposer key={ticket.id} onSend={onSend} />
        </div>
      ) : null}
      <ConfirmDialog
        open={isDeleteOpen}
        onOpenChange={setIsDeleteOpen}
        title="Delete this ticket?"
        description={`${ticket.ticketNumber} and its conversation will be removed. This cannot be undone.`}
        confirmLabel="Delete ticket"
        onConfirm={handleConfirmDelete}
      />
    </>
  );
}
