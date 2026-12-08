// app/programs/[programId]/emails/page.tsx
"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { useQueryStates, parseAsString, parseAsInteger, parseAsStringEnum } from "nuqs";
import { MailWarning, PlusIcon } from "lucide-react";
import { toast } from "sonner";
import {
  cancelParticipantReminder,
  getParticipantReminder,
  getProgramConfig,
  listParticipantReminders,
  type ApplicationFiltersInput,
  type ParticipantReminder,
  type ParticipantReminderDetail,
} from "@/src/shared/api-client";
import { Badge } from "@/src/ui/badge";
import { Button } from "@/src/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/src/ui/table";
import { EmptyState } from "@/src/admin/empty-state";
import { PageHeader } from "@/src/admin/page-header";
import { ConfirmDialog } from "@/src/admin/confirm-dialog";
import { FilterSelect } from "@/src/ui/select";
import { FilterPanel } from "@/src/ui/filter-panel";
import { useResolvedProgramId } from "@/app/hooks/useResolvedProgramId";
import { useProgramWriteAccess } from "@/app/hooks/useProgramWriteAccess";
import { programWritePermissions } from "@/lib/admin-access";
import { EmailComposer, type ComposerStep } from "@/app/components/reminders/EmailComposer";
import {
  participantsFilterParsers,
  toApplicationFilters,
} from "@/app/components/participants/participant-filters";
import { ReminderDeliveryDialog } from "@/app/components/reminders/ReminderDeliveryDialog";
import { formatWib } from "@/app/components/reminders/wib-time";
import {
  CANCELLABLE,
  DeliveryCell,
  EDITABLE,
  STATUS_LABEL,
  STATUS_OPTIONS,
  STATUS_VARIANT,
} from "@/app/components/reminders/email-status";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "An unexpected error occurred";
}

// Participant-list filter keys (plus `compose`) a link from the list may carry; the composer
// reads them once and they are cleared from the URL. The list's own params are prefixed.
const prefillParsers = { compose: parseAsString, ...participantsFilterParsers };
const PREFILL_RESET = Object.fromEntries(Object.keys(prefillParsers).map((key) => [key, null]));

type ComposerTarget = {
  reminder?: ParticipantReminder;
  initialFilters?: ApplicationFiltersInput;
  startStep?: ComposerStep;
};

const LIST_LIMIT = 20;

// URL-persisted filter state (nuqs) — mirrors the pattern in
// app/programs/[programId]/support-tickets/page.tsx.
const remindersFilterParsers = {
  emailSearch: parseAsString.withDefault("").withOptions({ clearOnDefault: true }),
  emailStatus: parseAsStringEnum(["", ...STATUS_OPTIONS])
    .withDefault("")
    .withOptions({ clearOnDefault: true }),
  emailPage: parseAsInteger.withDefault(1).withOptions({ clearOnDefault: true }),
};

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function ProgramEmailsPage() {
  const params = useParams<{ programId: string }>();
  const resolvedProgramId = useResolvedProgramId(params.programId);
  // The menu admits announcements:write and payments:write too; the API only
  // lets participants:write or program:write create, edit or cancel.
  const canWrite = useProgramWriteAccess(params.programId, programWritePermissions.reminders);

  const [reminders, setReminders] = useState<ParticipantReminder[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [composer, setComposer] = useState<ComposerTarget | null>(null);
  const [ffAnnounced, setFfAnnounced] = useState(false);

  const [cancelTarget, setCancelTarget] = useState<ParticipantReminder | null>(null);
  const [cancelling, setCancelling] = useState(false);

  const [delivery, setDelivery] = useState<ParticipantReminderDetail | null>(null);

  // All filters live in the URL via nuqs (batched updates -> single history write per change).
  const [filters, setFilters] = useQueryStates(remindersFilterParsers);
  const { emailSearch: searchQuery, emailStatus: statusFilter, emailPage: page } = filters;
  const totalPages = Math.max(1, Math.ceil(total / LIST_LIMIT));

  // Local input state for the search box so typing feels instant; synced to
  // the nuqs-backed `search` filter on a short debounce so we don't write to
  // the URL (and refetch) on every keystroke.
  const [searchInput, setSearchInput] = useState(searchQuery);
  const lastSyncedSearch = useRef(searchQuery);

  useEffect(() => {
    if (searchQuery !== lastSyncedSearch.current) {
      lastSyncedSearch.current = searchQuery;
      setSearchInput(searchQuery);
    }
  }, [searchQuery]);

  useEffect(() => {
    const handle = setTimeout(() => {
      if (searchInput !== searchQuery) {
        lastSyncedSearch.current = searchInput;
        void setFilters({ emailSearch: searchInput || null, emailPage: 1 });
      }
    }, 400);
    return () => clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchInput]);

  const hasActiveFilters = Boolean(searchQuery || statusFilter);
  const clearFilters = useCallback(() => {
    setSearchInput("");
    lastSyncedSearch.current = "";
    void setFilters({ emailSearch: null, emailStatus: null, emailPage: null });
  }, [setFilters]);

  const activeFilters = useMemo(() => {
    if (!statusFilter) return [];
    return [
      {
        key: "status",
        label: `Status: ${STATUS_LABEL[statusFilter]}`,
        onRemove: () => void setFilters({ emailStatus: null, emailPage: 1 }),
      },
    ];
  }, [statusFilter, setFilters]);

  const fetchReminders = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await listParticipantReminders(resolvedProgramId, {
        page,
        limit: LIST_LIMIT,
        status: statusFilter || undefined,
        search: searchQuery || undefined,
      });
      setReminders(response.data ?? []);
      setTotal(response.meta?.total ?? 0);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [resolvedProgramId, page, statusFilter, searchQuery]);

  useEffect(() => {
    void fetchReminders();
  }, [fetchReminders]);

  // Whether the FF filter may be used: results must be announced (date set and past).
  useEffect(() => {
    if (!resolvedProgramId) return;
    getProgramConfig(resolvedProgramId)
      .then((config) => {
        const at = config.fundingResultsAnnouncedAt;
        setFfAnnounced(Boolean(at) && new Date(at as string).getTime() <= Date.now());
      })
      .catch(() => setFfAnnounced(false));
  }, [resolvedProgramId]);

  // The participant list links here with ?compose=1&<its filters>. Read once, then clear
  // them so closing the composer does not reopen it.
  const [prefill, setPrefill] = useQueryStates(prefillParsers);
  useEffect(() => {
    if (prefill.compose !== "1" || !canWrite) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot hand-off from the URL
    setComposer({ initialFilters: toApplicationFilters(prefill) });
    void setPrefill(PREFILL_RESET);
  }, [prefill, canWrite, setPrefill]);

  function handleSaved() {
    setComposer(null);
    void fetchReminders();
  }

  async function handleCancelConfirm() {
    if (!cancelTarget) return;
    setCancelling(true);
    try {
      await cancelParticipantReminder(resolvedProgramId, cancelTarget.id);
      toast.success("Email cancelled. Anything not yet delivered will not send.");
      setCancelTarget(null);
      void fetchReminders();
    } catch (err) {
      // A 409 here means the dispatcher claimed it first — the admin needs to
      // know the send is genuinely under way, not that the click failed.
      toast.error(getErrorMessage(err));
      void fetchReminders();
    } finally {
      setCancelling(false);
    }
  }

  async function handleViewDelivery(reminder: ParticipantReminder) {
    try {
      setDelivery(await getParticipantReminder(resolvedProgramId, reminder.id));
    } catch (err) {
      toast.error(getErrorMessage(err));
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Emails"
        description="Email participants chosen by the participant-list filters. Review who receives it, then send now or pick a time."
        actions={
          canWrite ? (
            <Button size="sm" onClick={() => setComposer({})}>
              <PlusIcon className="mr-1.5 h-3.5 w-3.5" />
              New email
            </Button>
          ) : undefined
        }
      />

      <FilterPanel
        search={{
          value: searchInput,
          onChange: setSearchInput,
          placeholder: "Search by subject...",
        }}
        primary={
          <div className="w-full">
            <FilterSelect
              aria-label="Status"
              value={statusFilter}
              onChange={(e) => {
                void setFilters({
                  emailStatus: (e.target.value || null) as typeof statusFilter | null,
                  emailPage: 1,
                });
              }}
            >
              <option value="">All statuses</option>
              {STATUS_OPTIONS.map((status) => (
                <option key={status} value={status}>
                  {STATUS_LABEL[status]}
                </option>
              ))}
            </FilterSelect>
          </div>
        }
        activeFilters={activeFilters}
        resultCount={total}
        onClear={clearFilters}
        clearDisabled={!hasActiveFilters}
      />

      {loading && (
        <div className="flex items-center justify-center py-16">
          <span className="text-sm text-zinc-400">Loading emails…</span>
        </div>
      )}

      {!loading && error && (
        <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3">
          <p className="text-sm text-red-700">{error}</p>
          <Button
            size="sm"
            variant="outline"
            className="mt-2"
            onClick={() => void fetchReminders()}
          >
            Retry
          </Button>
        </div>
      )}

      {!loading && !error && reminders.length === 0 && (
        <EmptyState
          icon={MailWarning}
          title={hasActiveFilters ? "No emails match these filters" : "No emails yet"}
          description={
            hasActiveFilters
              ? "Try clearing the search or status filter."
              : canWrite
                ? "Pick participants with the list filters, write a message, then send or schedule it."
                : "Emails for this program will appear here."
          }
          action={
            hasActiveFilters
              ? { label: "Clear filters", onClick: clearFilters }
              : canWrite
                ? { label: "Write the first email", onClick: () => setComposer({}) }
                : undefined
          }
        />
      )}

      {!loading && !error && reminders.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Subject</TableHead>
              <TableHead>Send Time (WIB)</TableHead>
              <TableHead>Audience</TableHead>
              <TableHead>Email Delivery</TableHead>
              <TableHead>Status</TableHead>
              {canWrite && <TableHead>Actions</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {reminders.map((reminder) => {
              const editable = EDITABLE.includes(reminder.status);
              return (
                <TableRow key={reminder.id}>
                  <TableCell className="max-w-[18rem] truncate font-medium">
                    {reminder.subject}
                  </TableCell>
                  <TableCell className="text-sm text-zinc-500">
                    {formatWib(reminder.scheduledAt)}
                  </TableCell>
                  <TableCell className="tabular-nums">
                    {reminder.audienceCount ?? "—"}
                  </TableCell>
                  <TableCell>
                    <DeliveryCell reminder={reminder} onView={handleViewDelivery} />
                  </TableCell>
                  <TableCell>
                    <Badge variant={STATUS_VARIANT[reminder.status]}>
                      {STATUS_LABEL[reminder.status]}
                    </Badge>
                    {reminder.status === "failed" && reminder.failureReason && (
                      <p className="mt-1 max-w-[16rem] text-xs text-red-700">{reminder.failureReason}</p>
                    )}
                  </TableCell>
                  {canWrite && (
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setComposer({ reminder })}
                          disabled={!editable}
                        >
                          Edit
                        </Button>
                        {reminder.status === "failed" && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setComposer({ reminder, startStep: 2 })}
                          >
                            Reschedule
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="destructive"
                          onClick={() => setCancelTarget(reminder)}
                          disabled={!CANCELLABLE.includes(reminder.status)}
                        >
                          Cancel
                        </Button>
                      </div>
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      {!loading && !error && totalPages > 1 && (
        <div className="flex items-center justify-end gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={page <= 1}
            onClick={() => void setFilters({ emailPage: page - 1 })}
          >
            Previous
          </Button>
          <span className="text-xs text-zinc-600">
            Page {page} of {totalPages}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={page >= totalPages}
            onClick={() => void setFilters({ emailPage: page + 1 })}
          >
            Next
          </Button>
        </div>
      )}

      {composer && (
        <EmailComposer
          programId={resolvedProgramId}
          reminder={composer.reminder}
          initialFilters={composer.initialFilters}
          startStep={composer.startStep}
          ffAnnounced={ffAnnounced}
          onClose={() => setComposer(null)}
          onSaved={handleSaved}
        />
      )}

      <ConfirmDialog
        open={cancelTarget !== null}
        onOpenChange={(open) => !open && setCancelTarget(null)}
        title="Cancel this email?"
        description="It will not send, and anyone it has not reached yet will not get it. You can write a new one at any time."
        confirmLabel="Cancel email"
        cancelLabel="Keep it"
        loading={cancelling}
        onConfirm={handleCancelConfirm}
      />

      {delivery && (
        <ReminderDeliveryDialog delivery={delivery} onClose={() => setDelivery(null)} />
      )}
    </div>
  );
}
