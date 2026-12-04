// app/programs/[programId]/support-tickets/page.tsx
"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import {
  deleteProgramSupportTicket,
  listProgramSupportTicketAssignees,
  replyProgramSupportTicket,
  updateProgramSupportTicket,
  uploadFileViaPresignedUrl,
  type ProgramSupportTicketAttachment,
  type ProgramSupportTicketDetail,
  type ProgramSupportTicketPriority,
  type ProgramSupportTicketSummary,
} from "@/src/shared/api-client";
import { useAuth } from "@/app/contexts/AuthContext";
import { useProgramWriteAccess } from "@/app/hooks/useProgramWriteAccess";
import { getRequiredPermissionsForMenuItem, programWritePermissions } from "@/lib/admin-access";
import { cn } from "@/lib/utils";
import { IconTooltipButton } from "@/app/components/support/IconTooltipButton";
import { TICKETS_PAGE_SIZE } from "@/app/components/support/filters";
import { TicketDetailPane } from "@/app/components/support/TicketDetailPane";
import { TicketFilterBar } from "@/app/components/support/TicketFilterBar";
import { TicketList } from "@/app/components/support/TicketList";
import { TicketPagination } from "@/app/components/support/TicketPagination";
import type { AssigneeOption, StatusUpdate } from "@/app/components/support/TicketProperties";
import type { ComposerSendInput } from "@/app/components/support/ReplyComposer";
import { TicketStatusTabs } from "@/app/components/support/TicketStatusTabs";
import { useSupportFilters } from "@/app/components/support/useSupportFilters";
import { useTicketDetail } from "@/app/components/support/useTicketDetail";
import { useTicketList } from "@/app/components/support/useTicketList";
import { SUPPORT_TICKETS_CHANGED } from "@/app/components/support/types";

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

/** Fields a quick edit (priority, assignee, pin) changes, on the detail and on the list row. */
interface QuickEdit {
  request: { priority?: ProgramSupportTicketPriority; assignedTo?: string | null; pinned?: boolean };
  detail: Partial<ProgramSupportTicketDetail>;
  row: Partial<ProgramSupportTicketSummary>;
}

// The inbox hooks fetch on mount, so the permission check sits in a wrapper:
// an admin without the support menu's permission who opens the URL directly gets
// the notice and no 403 requests.
export default function SupportTicketsPage() {
  const params = useParams<{ programId: string }>();
  const canReadSupport = useProgramWriteAccess(params.programId, getRequiredPermissionsForMenuItem("support-tickets"));
  if (!canReadSupport) {
    return (
      <section className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-800">
        You do not have permission to view support tickets for this program.
      </section>
    );
  }
  return <SupportTicketsInbox />;
}

function SupportTicketsInbox() {
  const params = useParams<{ programId: string }>();
  const { adminProfile, accessiblePrograms, assignedPrograms, accessConfig } = useAuth();

  const selectedProgram = useMemo(
    () =>
      accessiblePrograms.find(
        (program) => program.programId === params.programId || program.programSlug === params.programId,
      ),
    [accessiblePrograms, params.programId],
  );
  const programId = selectedProgram?.programId ?? params.programId;
  const programName = selectedProgram?.programName ?? "Selected Program";
  const canWrite = useProgramWriteAccess(programId, programWritePermissions.support);
  const isAssignedProgramAdmin = assignedPrograms.some((program) => program.programId === programId);
  const canManageSupportTickets = accessConfig.isSuperAdmin || isAssignedProgramAdmin;

  const {
    filters,
    selectedId,
    searchInput,
    setSearchInput,
    updateFilters,
    setPage,
    clearFilters,
    selectTicket,
    showClear,
  } = useSupportFilters();
  const list = useTicketList(programId, filters);
  const detail = useTicketDetail(programId, selectedId);
  const [assignees, setAssignees] = useState<AssigneeOption[]>([]);
  const [isSavingStatus, setIsSavingStatus] = useState(false);

  // Once per program; a failure leaves only "Unassigned" and "Assign to me", without an error toast.
  useEffect(() => {
    let isCurrent = true;
    listProgramSupportTicketAssignees(programId)
      .then((result) => isCurrent && setAssignees(result))
      .catch(() => isCurrent && setAssignees([]));
    return () => {
      isCurrent = false;
    };
  }, [programId]);

  // Tells the layout to re-read the nav badge.
  const notifyChanged = useCallback(() => window.dispatchEvent(new Event(SUPPORT_TICKETS_CHANGED)), []);

  const refreshAll = useCallback(async () => {
    await Promise.all([list.reload(), detail.refresh()]);
    notifyChanged();
  }, [detail, list, notifyChanged]);

  const runQuickEdit = async (
    edit: QuickEdit,
    revert: QuickEdit,
    successMessage: string,
    reloadList = false,
  ) => {
    const ticket = detail.ticket;
    if (!ticket) return;
    detail.setTicket((prev) => (prev ? { ...prev, ...edit.detail } : prev));
    list.patchTicket(ticket.id, edit.row);
    try {
      await updateProgramSupportTicket(programId, ticket.id, edit.request);
      toast.success(successMessage);
      notifyChanged();
      // The server sorts pinned first, so the row has to move.
      if (reloadList) await list.reload();
    } catch (err) {
      detail.setTicket((prev) => (prev ? { ...prev, ...revert.detail } : prev));
      list.patchTicket(ticket.id, revert.row);
      toast.error(errorMessage(err, "Could not update the ticket."));
    }
  };

  const handlePriorityChange = (priority: ProgramSupportTicketPriority) => {
    const ticket = detail.ticket;
    if (!ticket) return;
    void runQuickEdit(
      { request: { priority }, detail: { priority }, row: { priority } },
      { request: {}, detail: { priority: ticket.priority }, row: { priority: ticket.priority } },
      "Priority updated",
    );
  };

  const handleAssigneeChange = (assigneeId: string | null) => {
    const ticket = detail.ticket;
    if (!ticket) return;
    const name = assignees.find((a) => a.id === assigneeId)?.name ?? null;
    const assignee = assigneeId ? { id: assigneeId, name } : null;
    void runQuickEdit(
      { request: { assignedTo: assigneeId }, detail: { assignedTo: assigneeId, assignee }, row: { assignee } },
      {
        request: {},
        detail: { assignedTo: ticket.assignedTo, assignee: ticket.assignee ?? null },
        row: { assignee: ticket.assignee ?? null },
      },
      assigneeId ? "Ticket assigned" : "Ticket unassigned",
    );
  };

  const handleTogglePin = () => {
    const ticket = detail.ticket;
    if (!ticket) return;
    const pinned = !(ticket.isPinned ?? false);
    void runQuickEdit(
      { request: { pinned }, detail: { isPinned: pinned }, row: { isPinned: pinned } },
      { request: {}, detail: { isPinned: !pinned }, row: { isPinned: !pinned } },
      pinned ? "Pinned for the team" : "Unpinned",
      true,
    );
  };

  const handleStatusSave = async (update: StatusUpdate) => {
    const ticket = detail.ticket;
    if (!ticket) return;
    setIsSavingStatus(true);
    try {
      await updateProgramSupportTicket(programId, ticket.id, update);
      toast.success("Status updated");
      await refreshAll();
    } catch (err) {
      toast.error(errorMessage(err, "Could not update the status."));
    } finally {
      setIsSavingStatus(false);
    }
  };

  const uploadAttachments = async (files: File[]): Promise<ProgramSupportTicketAttachment[]> => {
    const results = await Promise.all(
      files.map((file) =>
        uploadFileViaPresignedUrl(file, {
          userId: adminProfile?.userId ?? "",
          brandId: selectedProgram?.brandId ?? "",
          programId,
          assetType: "support-attachment",
          bucket: "documents",
        }),
      ),
    );
    return results.map((result, index) => ({
      fileId: result.fileId,
      fileName: files[index].name,
      fileUrl: result.publicUrl ?? "",
      mimeType: files[index].type,
    }));
  };

  // Rejects when the reply did not go out, so the composer keeps its draft.
  const handleSend = async ({ message, isInternalNote, files, closeAfter }: ComposerSendInput) => {
    const ticket = detail.ticket;
    if (!ticket) throw new Error("No ticket selected");
    try {
      const attachments = files.length > 0 ? await uploadAttachments(files) : undefined;
      await replyProgramSupportTicket(programId, ticket.id, { message, attachments, isInternalNote });
    } catch (err) {
      toast.error(errorMessage(err, "Failed to send."));
      throw err;
    }
    if (closeAfter) {
      try {
        await updateProgramSupportTicket(programId, ticket.id, { status: "closed" });
      } catch (err) {
        toast.error(`Reply sent, but closing the ticket failed: ${errorMessage(err, "unknown error")}`);
      }
    }
    await refreshAll();
  };

  const handleDelete = async () => {
    const ticket = detail.ticket;
    if (!ticket) return;
    try {
      await deleteProgramSupportTicket(programId, ticket.id);
    } catch (err) {
      toast.error(errorMessage(err, "Failed to delete the ticket."));
      throw err;
    }
    toast.success("Ticket deleted");
    selectTicket(null);
    await list.reload();
    notifyChanged();
  };

  if (!canManageSupportTickets) {
    return (
      <section className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-800">
        Support ticket management is available only for assigned program admins.
      </section>
    );
  }

  const isFiltered = showClear || filters.status !== "";
  const participantId = detail.ticket?.participant?.id;

  return (
    // Bounded height: viewport minus navbar (h-16) minus the shell's main padding (py-6 x2) = 7rem.
    // Only the list and the thread scroll; the page itself does not.
    <div className="flex h-[calc(100dvh-7rem)] min-h-[28rem] flex-col gap-3">
      <div className="flex shrink-0 items-center justify-between gap-3">
        <h1 className="text-base font-semibold text-zinc-900">
          Support tickets <span className="ml-1 text-sm font-normal text-zinc-500">{programName}</span>
        </h1>
        <IconTooltipButton
          label="Refresh"
          onClick={() => void refreshAll()}
          disabled={list.isLoading}
        >
          <RefreshCw className={cn("h-4 w-4", list.isLoading && "animate-spin")} />
        </IconTooltipButton>
      </div>

      <div className="flex min-h-0 flex-1 gap-4">
        {/* List pane: below xl it is replaced by the detail pane once a ticket is selected. */}
        <aside
          className={cn(
            "min-h-0 w-full flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white xl:flex xl:w-[380px] xl:shrink-0",
            selectedId ? "hidden" : "flex",
          )}
        >
          <div className="shrink-0 space-y-2 p-3">
            <TicketFilterBar
              searchInput={searchInput}
              onSearchChange={setSearchInput}
              priority={filters.priority}
              assignee={filters.assignee}
              sort={filters.sort}
              assignees={assignees}
              onChange={updateFilters}
              showClear={showClear && list.tickets.length > 0}
              onClear={() => clearFilters()}
            />
            <TicketStatusTabs
              counts={list.counts}
              activeStatus={filters.status}
              onStatusChange={(status) => updateFilters({ status })}
            />
          </div>
          <TicketList
            tickets={list.tickets}
            isLoading={list.isLoading}
            error={list.error}
            selectedId={selectedId}
            activeStatus={filters.status}
            isFiltered={isFiltered}
            onSelect={selectTicket}
            onClearFilters={() => clearFilters({ includeStatus: true })}
          />
          <TicketPagination
            page={filters.page}
            pageSize={TICKETS_PAGE_SIZE}
            total={list.total}
            onPageChange={setPage}
          />
        </aside>

        <section
          className={cn(
            // overflow-y-auto is the fallback: when header + thread minimum + composer do not fit, the pane scrolls.
            "relative min-h-0 min-w-0 flex-1 flex-col overflow-y-auto rounded-xl border border-zinc-200 bg-white xl:flex",
            selectedId ? "flex" : "hidden",
          )}
        >
          <TicketDetailPane
            ticket={detail.ticket}
            isLoading={detail.isLoading}
            error={detail.error}
            hasSelection={selectedId !== null}
            assignees={assignees}
            adminId={adminProfile?.id}
            canWrite={canWrite}
            participantHref={participantId ? `/programs/${params.programId}/participants/${participantId}` : null}
            isSavingStatus={isSavingStatus}
            onPriorityChange={handlePriorityChange}
            onAssigneeChange={handleAssigneeChange}
            onTogglePin={handleTogglePin}
            onStatusSave={handleStatusSave}
            onSend={handleSend}
            onDelete={handleDelete}
            onBack={() => selectTicket(null)}
          />
        </section>
      </div>
    </div>
  );
}
