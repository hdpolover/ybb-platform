// app/components/reminders/ReminderAudienceCard.tsx
"use client";

import { Users } from "lucide-react";
import { Badge } from "@/src/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/src/ui/table";
import { formatWib } from "./wib-time";
import type { ReminderAudiencePreview } from "@/src/shared/api-client";

export const formatCount = (n: number) => n.toLocaleString("en-US");
export const recipientLabel = (n: number) => `${formatCount(n)} ${n === 1 ? "recipient" : "recipients"}`;

interface ReminderAudienceCardProps {
  audience: ReminderAudiencePreview | null;
  loading: boolean;
  error: string | null;
}

/**
 * Who the current filters would email right now. The count is the true total;
 * the table is capped server-side at `listLimit`.
 */
export function ReminderAudienceCard({ audience, loading, error }: ReminderAudienceCardProps) {
  if (error) {
    return (
      <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
        Could not load the recipient list: {error}
      </p>
    );
  }
  if (loading || !audience) {
    return (
      <div className="rounded-lg border border-zinc-200 bg-white px-4 py-6">
        <span className="text-sm text-zinc-400">Loading recipients…</span>
      </div>
    );
  }

  const capped = audience.count > audience.members.length;

  return (
    <div className="space-y-3 rounded-lg border border-zinc-200 bg-white p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-zinc-400" />
          <span className="text-lg font-semibold tabular-nums text-zinc-900">
            {recipientLabel(audience.count)}
          </span>
        </div>
        {capped && (
          <span className="text-xs text-zinc-400">showing the first {audience.members.length}</span>
        )}
      </div>
      <p className="text-xs text-zinc-500">
        The list is recomputed when the email goes out, so people who stop matching drop out and
        new matches are added. If the list has more than doubled by then, the email is held as
        failed so you can confirm it again.
      </p>

      {audience.count === 0 ? (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
          Nobody matches these filters right now.
        </p>
      ) : (
        <div className="max-h-[18rem] overflow-y-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Participant</TableHead>
                <TableHead>Email</TableHead>
                <TableHead>Application</TableHead>
                <TableHead>Registration Fee</TableHead>
                <TableHead>Registered</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {audience.members.map((member) => (
                <TableRow key={member.applicationId}>
                  <TableCell className="font-medium">{member.participantName}</TableCell>
                  <TableCell className="text-sm text-zinc-500">{member.email}</TableCell>
                  <TableCell>
                    <Badge variant={member.applicationStatus === "draft" ? "secondary" : "info"}>
                      {member.applicationStatus.replace(/_/g, " ")}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Badge variant="warning">{member.registrationPaymentStatus}</Badge>
                  </TableCell>
                  <TableCell className="text-sm text-zinc-500">{formatWib(member.registeredAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
