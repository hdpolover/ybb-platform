// app/components/reminders/EmailsTable.tsx
"use client";

import { Badge } from "@/src/ui/badge";
import { Button } from "@/src/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/src/ui/table";
import type { ParticipantReminder } from "@/src/shared/api-client";
import { CANCELLABLE, DeliveryCell, EDITABLE, STATUS_LABEL, STATUS_VARIANT } from "./email-status";
import { formatWib } from "./wib-time";

interface EmailsTableProps {
  reminders: ParticipantReminder[];
  canWrite: boolean;
  onEdit: (reminder: ParticipantReminder) => void;
  onReschedule: (reminder: ParticipantReminder) => void;
  onCancel: (reminder: ParticipantReminder) => void;
  onViewDelivery: (reminder: ParticipantReminder) => void;
}

export function EmailsTable({ reminders, canWrite, onEdit, onReschedule, onCancel, onViewDelivery }: EmailsTableProps) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Subject</TableHead>
          <TableHead>Author</TableHead>
          <TableHead>Send Time (WIB)</TableHead>
          <TableHead>Audience</TableHead>
          <TableHead>Email Delivery</TableHead>
          <TableHead>Status</TableHead>
          {canWrite && <TableHead>Actions</TableHead>}
        </TableRow>
      </TableHeader>
      <TableBody>
        {reminders.map((reminder) => (
          <TableRow key={reminder.id}>
            <TableCell className="max-w-[18rem] truncate font-medium">{reminder.subject}</TableCell>
            <TableCell className="max-w-[10rem] truncate text-sm text-zinc-500">{reminder.createdBy?.name ?? "—"}</TableCell>
            <TableCell className="text-sm text-zinc-500">{formatWib(reminder.scheduledAt)}</TableCell>
            <TableCell className="tabular-nums">{reminder.audienceCount ?? "—"}</TableCell>
            <TableCell>
              <DeliveryCell reminder={reminder} onView={onViewDelivery} />
            </TableCell>
            <TableCell>
              <Badge variant={STATUS_VARIANT[reminder.status]}>{STATUS_LABEL[reminder.status]}</Badge>
              {reminder.status === "failed" && reminder.failureReason && (
                <p className="mt-1 max-w-[16rem] text-xs text-red-700">{reminder.failureReason}</p>
              )}
            </TableCell>
            {canWrite && (
              <TableCell>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="outline" onClick={() => onEdit(reminder)} disabled={!EDITABLE.includes(reminder.status)}>
                    Edit
                  </Button>
                  {reminder.status === "failed" && (
                    <Button size="sm" variant="outline" onClick={() => onReschedule(reminder)}>
                      Reschedule
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => onCancel(reminder)}
                    disabled={!CANCELLABLE.includes(reminder.status)}
                  >
                    Cancel
                  </Button>
                </div>
              </TableCell>
            )}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
