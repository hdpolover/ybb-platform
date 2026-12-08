// services/admin-dashboard/app/programs/[programId]/contacts/ContactsTable.tsx
"use client";

import { Pencil, UserMinus, Users } from "lucide-react";
import { EmptyState } from "@/src/admin/empty-state";
import { Badge, type BadgeProps } from "@/src/ui/badge";
import { RowActions } from "@/src/ui/row-actions";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/src/ui/table";
import { formatDate } from "@/lib/utils";
import type { PartnerContact, PartnerContactStatus } from "@/lib/partner-contacts-api";

const STATUS_PILL: Record<PartnerContactStatus, { label: string; variant: BadgeProps["variant"]; hint?: string }> = {
  subscribed: { label: "Subscribed", variant: "success" },
  unsubscribed: { label: "Unsubscribed", variant: "secondary" },
  blocked: { label: "Blocked", variant: "warning", hint: "Bounced or reported spam" },
};

type Props = {
  contacts: PartnerContact[];
  hasFilters: boolean;
  onEdit: (contact: PartnerContact) => void;
  onUnsubscribe: (contact: PartnerContact) => void;
  onAdd: () => void;
};

export function ContactsTable({ contacts, hasFilters, onEdit, onUnsubscribe, onAdd }: Props) {
  if (contacts.length === 0) {
    return (
      <EmptyState
        icon={Users}
        title={hasFilters ? "No contacts match these filters" : "No partner contacts yet"}
        description={hasFilters ? "Try a different search or clear the filters." : "Add one contact or upload a CSV or Excel file."}
        action={hasFilters ? undefined : { label: "Add contact", onClick: onAdd }}
      />
    );
  }

  return (
    <div className="rounded-lg border border-zinc-200 bg-white">
      <Table className="min-w-[1000px]">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            {["Name", "Institution", "Email", "Type", "Country", "Status", "Added by", "Added"].map((h) => (
              <TableHead key={h} className="whitespace-nowrap">{h}</TableHead>
            ))}
            <TableHead className="w-24"><span className="sr-only">Actions</span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {contacts.map((c) => {
            const pill = STATUS_PILL[c.status];
            return (
              // Rows are not clickable, so no hover tone (the base TableRow adds one).
              <TableRow key={c.id} className="hover:bg-transparent">
                <TableCell className="min-w-[10rem] font-medium text-zinc-900">{c.name || "—"}</TableCell>
                <TableCell className="min-w-[10rem] text-zinc-700">{c.institution ?? "—"}</TableCell>
                <TableCell className="min-w-[15rem] break-all text-zinc-700">{c.email}</TableCell>
                <TableCell className="capitalize text-zinc-700">{c.type ?? "—"}</TableCell>
                <TableCell className="text-zinc-700">{c.country ?? "—"}</TableCell>
                <TableCell>
                  <Badge variant={pill.variant} title={pill.hint}>{pill.label}</Badge>
                </TableCell>
                <TableCell className="text-zinc-500">{c.addedBy?.name ?? "—"}</TableCell>
                <TableCell className="whitespace-nowrap text-zinc-500">{c.addedAt ? formatDate(c.addedAt) : "—"}</TableCell>
                <TableCell>
                  <RowActions
                    primary={[
                      { label: "Edit", icon: Pencil, onClick: () => onEdit(c) },
                      ...(c.status === "subscribed"
                        ? [{ label: "Unsubscribe", icon: UserMinus, onClick: () => onUnsubscribe(c) }]
                        : []),
                    ]}
                  />
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
