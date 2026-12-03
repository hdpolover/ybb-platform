// app/components/support/TicketProperties.tsx
"use client";

import { useEffect, useMemo, useState } from "react";
import type {
  ProgramSupportTicketDetail,
  ProgramSupportTicketPriority,
  ProgramSupportTicketStatus,
} from "@/src/shared/api-client";
import { Button } from "@/src/ui/button";
import { Select } from "@/src/ui/select";
import { PRIORITY_CONFIG, PRIORITY_OPTIONS, STATUS_CONFIG, STATUS_OPTIONS } from "./types";

export interface AssigneeOption {
  id: string;
  name: string;
}

export interface StatusUpdate {
  status: ProgramSupportTicketStatus;
  resolution?: string;
  closedReason?: string;
}

interface TicketPropertiesProps {
  ticket: ProgramSupportTicketDetail;
  assignees: AssigneeOption[];
  adminId: string | undefined;
  /** False without support:write: every control is disabled. */
  canWrite: boolean;
  isSavingStatus: boolean;
  onPriorityChange: (priority: ProgramSupportTicketPriority) => void;
  onAssigneeChange: (assigneeId: string | null) => void;
  /** Status is never saved on change: it emails the participant. */
  onStatusSave: (update: StatusUpdate) => Promise<void>;
}

/** "Assign to me" first, then everyone else; keeps the current assignee selectable if /assignees failed. */
export function buildAssigneeOptions(
  assignees: AssigneeOption[],
  adminId: string | undefined,
  current: { id: string; name: string | null } | null,
): AssigneeOption[] {
  const myName = assignees.find((a) => a.id === adminId)?.name;
  const mine: AssigneeOption[] = adminId
    ? [{ id: adminId, name: current?.id === adminId ? `${myName ?? current.name ?? "You"} (you)` : "Assign to me" }]
    : [];
  const others = assignees.filter((a) => a.id !== adminId);
  const hasCurrent = !current || current.id === adminId || others.some((a) => a.id === current.id);
  const orphan: AssigneeOption[] = hasCurrent || !current ? [] : [{ id: current.id, name: current.name ?? "Assigned admin" }];
  return [...mine, ...orphan, ...others];
}

export function TicketProperties({
  ticket,
  assignees,
  adminId,
  canWrite,
  isSavingStatus,
  onPriorityChange,
  onAssigneeChange,
  onStatusSave,
}: TicketPropertiesProps) {
  const [pendingStatus, setPendingStatus] = useState<ProgramSupportTicketStatus>(ticket.status);
  const [note, setNote] = useState("");

  // A saved status (or another ticket) resets the pending edit.
  useEffect(() => {
    setPendingStatus(ticket.status);
    setNote("");
  }, [ticket.id, ticket.status]);

  const currentAssignee = ticket.assignee ?? (ticket.assignedTo ? { id: ticket.assignedTo, name: null } : null);
  const assigneeOptions = useMemo(
    () => buildAssigneeOptions(assignees, adminId, currentAssignee),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [assignees, adminId, currentAssignee?.id, currentAssignee?.name],
  );

  const isDirty = pendingStatus !== ticket.status;
  const needsNote = pendingStatus === "resolved" || pendingStatus === "closed";

  const submitStatus = () => {
    const trimmed = note.trim() || undefined;
    void onStatusSave({
      status: pendingStatus,
      ...(pendingStatus === "resolved" ? { resolution: trimmed } : {}),
      ...(pendingStatus === "closed" ? { closedReason: trimmed } : {}),
    });
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <div className="flex items-end gap-2">
          <div className="w-40">
            <Select
              label="Status"
              className="h-8 text-xs"
              disabled={!canWrite || isSavingStatus}
              value={pendingStatus}
              onChange={(e) => setPendingStatus(e.target.value as ProgramSupportTicketStatus)}
            >
              {STATUS_OPTIONS.map((status) => (
                <option key={status} value={status}>
                  {STATUS_CONFIG[status].label}
                </option>
              ))}
            </Select>
          </div>
          {isDirty ? (
            <>
              <Button type="button" size="sm" loading={isSavingStatus} onClick={submitStatus}>
                Update status
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isSavingStatus}
                onClick={() => setPendingStatus(ticket.status)}
              >
                Cancel
              </Button>
            </>
          ) : null}
        </div>

        <div className="w-32">
          <Select
            label="Priority"
            className="h-8 text-xs"
            disabled={!canWrite}
            value={ticket.priority}
            onChange={(e) => onPriorityChange(e.target.value as ProgramSupportTicketPriority)}
          >
            {PRIORITY_OPTIONS.map((priority) => (
              <option key={priority} value={priority}>
                {PRIORITY_CONFIG[priority].label}
              </option>
            ))}
          </Select>
        </div>

        <div className="w-48">
          <Select
            label="Assignee"
            className="h-8 text-xs"
            disabled={!canWrite}
            value={currentAssignee?.id ?? ""}
            onChange={(e) => onAssigneeChange(e.target.value || null)}
          >
            <option value="">Unassigned</option>
            {assigneeOptions.map((option) => (
              <option key={option.id} value={option.id}>
                {option.name}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {isDirty && needsNote ? (
        <div className="space-y-1">
          <label htmlFor="ticket-status-note" className="block text-[11px] font-medium text-zinc-500">
            {pendingStatus === "resolved" ? "Resolution note (optional)" : "Close reason (optional)"}
          </label>
          <textarea
            id="ticket-status-note"
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            disabled={isSavingStatus}
            placeholder={
              pendingStatus === "resolved"
                ? "Describe how this ticket was resolved..."
                : "Reason for closing this ticket..."
            }
            className="w-full resize-none rounded-md border border-zinc-200 bg-white px-2.5 py-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:bg-zinc-50"
          />
        </div>
      ) : null}
    </div>
  );
}
