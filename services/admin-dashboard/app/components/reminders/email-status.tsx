// app/components/reminders/email-status.tsx
"use client";

import type { ParticipantReminder, ParticipantReminderStatus } from "@/src/shared/api-client";

export const STATUS_VARIANT: Record<
  ParticipantReminderStatus,
  "secondary" | "info" | "warning" | "success" | "destructive"
> = {
  draft: "secondary",
  scheduled: "info",
  sending: "warning",
  sent: "success",
  cancelled: "destructive",
  failed: "destructive",
};

export const STATUS_LABEL: Record<ParticipantReminderStatus, string> = {
  draft: "Draft",
  scheduled: "Scheduled",
  sending: "Sending",
  sent: "Sent",
  cancelled: "Cancelled",
  failed: "Failed",
};

export const STATUS_OPTIONS: ParticipantReminderStatus[] = [
  "draft",
  "scheduled",
  "sending",
  "sent",
  "cancelled",
  "failed",
];

// Statuses the API lets an admin edit, and cancel.
export const EDITABLE: ParticipantReminderStatus[] = ["draft", "scheduled", "failed"];
export const CANCELLABLE: ParticipantReminderStatus[] = [...EDITABLE, "sending"];

/**
 * "N sent / M failed" once outcomes have been reported. Deliberately never
 * renders a bare "0 sent" for an email that has not run — that would read as
 * a failed send rather than as a message still waiting for its time.
 */
export function DeliveryCell({
  reminder,
  onView,
}: {
  reminder: ParticipantReminder;
  onView: (reminder: ParticipantReminder) => void;
}) {
  const { sent, failed, pending, total } = reminder.summary;
  if (reminder.status === "draft" || reminder.status === "scheduled") {
    return <span className="text-sm text-zinc-400">—</span>;
  }
  if (total === 0) {
    if (reminder.status === "cancelled" || reminder.status === "failed") {
      return <span className="text-sm text-zinc-400">Never sent</span>;
    }
    if (reminder.audienceCount === 0) {
      return <span className="text-sm text-zinc-500">Nobody matched — sent to 0</span>;
    }
  }

  return (
    <button
      type="button"
      onClick={() => onView(reminder)}
      className="cursor-pointer text-sm underline underline-offset-2"
    >
      <span className="tabular-nums text-emerald-700">
        {reminder.status === "sending" ? `${sent} of ${total} sent` : `${sent} sent`}
      </span>
      {failed > 0 && <span className="tabular-nums text-red-700"> / {failed} failed</span>}
      {pending > 0 && reminder.status !== "sending" && (
        <span className="tabular-nums text-zinc-500"> / {pending} pending</span>
      )}
    </button>
  );
}

