// app/components/reminders/ReminderDeliveryDialog.tsx
"use client";

import { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/src/ui/dialog";
import { Badge } from "@/src/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/src/ui/table";
import { FilterSelect } from "@/src/ui/select";
import { TicketPagination } from "@/app/components/support/TicketPagination";
import { formatWib } from "./wib-time";
import {
  listParticipantReminderRecipients,
  type Paginated,
  type ParticipantReminderDetail,
  type ParticipantReminderRecipientSend,
} from "@/src/shared/api-client";

// ─── Types ────────────────────────────────────────────────────────────────────

const PAGE_SIZE = 50;

interface ReminderDeliveryDialogProps {
  programId: string;
  delivery: ParticipantReminderDetail;
  onClose: () => void;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const STATUS_VARIANT: Record<
  ParticipantReminderRecipientSend["status"],
  "success" | "destructive" | "secondary"
> = {
  sent: "success",
  failed: "destructive",
  pending: "secondary",
  queued: "secondary",
  cancelled: "secondary",
};

const STATUS_LABEL: Record<ParticipantReminderRecipientSend["status"], string> = {
  sent: "Sent",
  failed: "Failed",
  pending: "Pending",
  queued: "Queued",
  cancelled: "Cancelled",
};

type RecipientStatus = ParticipantReminderRecipientSend["status"];
type PageResult = { key: string; page?: Paginated<ParticipantReminderRecipientSend>; error?: string };

// ─── Main Component ───────────────────────────────────────────────────────────

export function ReminderDeliveryDialog({
  programId,
  delivery,
  onClose,
}: ReminderDeliveryDialogProps) {
  const { summary } = delivery;
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<RecipientStatus | "">("");
  const [result, setResult] = useState<PageResult | null>(null);
  const key = `${page}#${status}`;

  // The result only counts while its key matches, so a
  // slow earlier page can never overwrite the one on screen.
  useEffect(() => {
    if (!delivery.hasSendLog) return;
    let stale = false;
    listParticipantReminderRecipients(programId, delivery.id, {
      page,
      limit: PAGE_SIZE,
      status: status || undefined,
    })
      .then((data) => !stale && setResult({ key, page: data }))
      .catch((err) => !stale && setResult({ key, error: err instanceof Error ? err.message : "Could not load the delivery log" }));
    return () => {
      stale = true;
    };
  }, [programId, delivery.id, delivery.hasSendLog, page, status, key]);

  const current = result?.key === key ? result : null;
  const recipients = current?.page?.data ?? [];

  const dispatchedToNobody =
    !delivery.hasSendLog && delivery.audienceCount === 0 && delivery.sentAt !== null;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Email delivery — {delivery.subject}</DialogTitle>
          <DialogDescription>
            Who this email was sent to when it went out at{" "}
            {formatWib(delivery.sentAt ?? delivery.dispatchedAt)}.
          </DialogDescription>
        </DialogHeader>

        {dispatchedToNobody ? (
          <p className="rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
            Nobody matched the recipient filters when this email came due, so nothing
            was sent. That is a completed run, not a failed one.
          </p>
        ) : !delivery.hasSendLog ? (
          <p className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            No delivery records for this email yet. If it has not reached its send
            time, this is expected — it has not fanned out.
          </p>
        ) : (
          <>
            <div className="flex items-center gap-4 text-sm">
              <span className="tabular-nums text-emerald-700">{summary.sent} sent</span>
              <span className="tabular-nums text-red-700">{summary.failed} failed</span>
              {summary.pending > 0 && (
                <span className="tabular-nums text-zinc-500">
                  {summary.pending} awaiting confirmation
                </span>
              )}
            </div>

            <FilterSelect
              aria-label="Delivery status"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value as RecipientStatus | "");
                setPage(1);
              }}
            >
              <option value="">All statuses</option>
              {(Object.keys(STATUS_LABEL) as RecipientStatus[]).map((value) => (
                <option key={value} value={value}>
                  {STATUS_LABEL[value]}
                </option>
              ))}
            </FilterSelect>

            {current?.error ? (
              <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                {current.error}
              </p>
            ) : !current ? (
              <p className="py-6 text-center text-sm text-zinc-400">Loading delivery log…</p>
            ) : recipients.length === 0 ? (
              <p className="py-6 text-center text-sm text-zinc-500">No recipients with this status.</p>
            ) : (
              <>
                <div className="max-h-[50vh] overflow-y-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Participant</TableHead>
                        <TableHead>Email</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Sent</TableHead>
                        <TableHead>Detail</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {recipients.map((recipient) => (
                        <TableRow key={recipient.participantId}>
                          <TableCell className="font-medium">{recipient.participantName}</TableCell>
                          <TableCell className="text-sm text-zinc-500">{recipient.email}</TableCell>
                          <TableCell>
                            <Badge variant={STATUS_VARIANT[recipient.status]}>{STATUS_LABEL[recipient.status]}</Badge>
                          </TableCell>
                          <TableCell className="text-sm text-zinc-500">
                            {recipient.sentAt ? formatWib(recipient.sentAt) : "—"}
                          </TableCell>
                          <TableCell className="max-w-[16rem] text-sm text-zinc-500">
                            {recipient.errorMessage ? (
                              <span className="text-red-700">{recipient.errorMessage}</span>
                            ) : (
                              (recipient.providerMessageId ?? "—")
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <TicketPagination
                  page={page}
                  pageSize={PAGE_SIZE}
                  total={current?.page?.meta.total ?? 0}
                  onPageChange={setPage}
                />
              </>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
