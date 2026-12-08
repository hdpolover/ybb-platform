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
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            {["Contact", "Email", "Type", "Country", "Status", "Added"].map((h) => (
              // Type and Country fold into the email cell below xl: the shell's fixed 256px sidebar leaves ~700px at 1024.
              <TableHead key={h} className={`whitespace-nowrap px-3${h === "Type" || h === "Country" ? " hidden xl:table-cell" : ""}`}>{h}</TableHead>
            ))}
            <TableHead className="sticky right-0 w-20 bg-white px-3"><span className="sr-only">Actions</span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {contacts.map((c) => {
            const pill = STATUS_PILL[c.status];
            return (
              // Rows are not clickable, so no hover tone (the base TableRow adds one).
              <TableRow key={c.id} className="hover:bg-transparent">
                <TableCell className="max-w-[10rem] px-3 xl:max-w-[14rem]">
                  <p className="truncate font-medium text-zinc-900" title={c.name || undefined}>{c.name || "—"}</p>
                  {c.institution && <p className="truncate text-xs text-zinc-500" title={c.institution}>{c.institution}</p>}
                </TableCell>
                <TableCell className="max-w-[10rem] px-3 text-zinc-700 xl:max-w-[15rem]">
                  <p className="truncate" title={c.email}>{c.email}</p>
                  <p className="truncate text-xs capitalize text-zinc-500 xl:hidden">{[c.type, c.country].filter(Boolean).join(" · ") || "—"}</p>
                </TableCell>
                <TableCell className="hidden px-3 capitalize text-zinc-700 xl:table-cell">{c.type ?? "—"}</TableCell>
                <TableCell className="hidden px-3 text-zinc-700 xl:table-cell">{c.country ?? "—"}</TableCell>
                <TableCell className="px-3">
                  <Badge variant={pill.variant} title={pill.hint}>{pill.label}</Badge>
                </TableCell>
                <TableCell className="whitespace-nowrap px-3 text-xs text-zinc-500">
                  <p>{c.addedAt ? formatDate(c.addedAt) : "—"}</p>
                  {c.addedBy && <p className="max-w-[8rem] truncate" title={c.addedBy.name}>{c.addedBy.name}</p>}
                </TableCell>
                {/* Sticky as a safety net: actions stay reachable if the table ever outgrows its container. */}
                <TableCell className="sticky right-0 bg-white px-3">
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
