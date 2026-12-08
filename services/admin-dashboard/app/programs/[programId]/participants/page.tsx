"use client";

import { useEffect, useState, useCallback, useMemo } from "react";
import { useParams } from "next/navigation";
import { useQueryStates } from "nuqs";
import { AlertTriangle, Eye } from "lucide-react";
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  UsersIcon,
} from "@heroicons/react/24/outline";
import {
  exportApplicationsExcel,
  getProgramConfig,
  listApplications,
  type Application,
} from "@/src/shared/api-client";
import { useAuth } from "@/app/contexts/AuthContext";
import { EmptyState } from "@/src/admin/empty-state";
import { RowActions } from "@/src/ui/row-actions";
import { formatDate } from "@/lib/utils";
import { PAYMENT_BADGE, STATUS_BADGE, STATUS_LABEL } from "@/lib/application-badges";
import { getFfResultsHiddenNotice } from "@/lib/ff-results-notice";
import { saveParticipantNav } from "@/lib/participant-nav";
import { FfResultBadge, FfResultBulkAction } from "@/app/components/participants/FfResult";
import { EmailTheseLink } from "@/app/components/participants/EmailTheseLink";
import { ParticipantFilters, type ParticipantFilterPatch } from "@/app/components/participants/ParticipantFilters";
import { participantsFilterParsers, toApplicationFilters } from "@/app/components/participants/participant-filters";
import { useProgramWriteAccess } from "@/app/hooks/useProgramWriteAccess";
import { programWritePermissions } from "@/lib/admin-access";

const regionNames = typeof Intl !== "undefined" ? new Intl.DisplayNames(["en"], { type: "region" }) : null;
function formatCountry(raw: string | null | undefined): string {
  if (!raw) return "—";
  if (regionNames && /^[A-Z]{2}$/.test(raw)) {
    try { return regionNames.of(raw) ?? raw; } catch { return raw; }
  }
  return raw;
}

export default function ParticipantsPage() {
  const params = useParams<{ programId: string }>();
  const { accessiblePrograms } = useAuth();

  const resolvedProgram = useMemo(() => {
    return accessiblePrograms.find(
      (p) => p.programId === params.programId || p.programSlug === params.programId,
    );
  }, [accessiblePrograms, params.programId]);
  const resolvedProgramId = resolvedProgram?.programId ?? params.programId;
  const resolvedBrandId = resolvedProgram?.brandId ?? "";
  // The FF result bulk action (and the row selection that feeds it) needs review:write or applications:write.
  const canDecideFunding = useProgramWriteAccess(params.programId, programWritePermissions.fundingDecision);

  const [items, setItems] = useState<Application[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Row selection for the bulk FF-result action; only Fully Funded rows are selectable.
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  // undefined = not loaded yet (or failed); null = loaded, no date scheduled.
  const [ffAnnouncedAt, setFfAnnouncedAt] = useState<string | null | undefined>(undefined);

  // All filters live in the URL via nuqs (batched updates -> single history write per change).
  const [filters, setFilters] = useQueryStates(participantsFilterParsers);
  const { page, pageSize, sortBy, sortOrder, startDate, endDate } = filters;
  const updateFilters = useCallback(
    (patch: ParticipantFilterPatch) => void setFilters({ ...patch, page: 1 }),
    [setFilters],
  );

  const hasInvalidDateRange = Boolean(startDate && endDate && startDate > endDate);
  const showingFrom = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const showingTo = total === 0 ? 0 : showingFrom + items.length - 1;

  const fetchParticipants = useCallback(async () => {
    if (!resolvedProgramId) return;

    if (hasInvalidDateRange) {
      setItems([]);
      setTotal(0);
      setLoading(false);
      setError("Start date must be on or before end date.");
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const res = await listApplications({
        ...toApplicationFilters(filters),
        programId: resolvedProgramId,
        sortBy,
        sortOrder,
        limit: pageSize,
        offset: (page - 1) * pageSize,
      });
      setItems(res.data);
      setTotal(res.total);
      setSelectedIds(new Set());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  }, [
    resolvedProgramId,
    hasInvalidDateRange,
    filters,
    sortBy,
    sortOrder,
    page,
    pageSize,
  ]);

  useEffect(() => {
    void fetchParticipants();
  }, [fetchParticipants]);

  useEffect(() => {
    if (!resolvedProgramId) return;
    getProgramConfig(resolvedProgramId)
      .then((config) => setFfAnnouncedAt(config.fundingResultsAnnouncedAt ?? null))
      .catch(() => setFfAnnouncedAt(undefined));
  }, [resolvedProgramId]);

  // Hand the displayed order to the detail page's prev/next. Keyed by the route param, as the detail URL carries it.
  useEffect(() => {
    if (items.length === 0) return;
    saveParticipantNav(params.programId, {
      ids: items.map((app) => app.participantId),
      listHref: window.location.pathname + window.location.search,
    });
  }, [items, params.programId]);

  const selectableIds = useMemo(
    () => items.filter((app) => app.applicationCategory === "fully_funded").map((app) => app.id),
    [items],
  );
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selectedIds.has(id));
  const toggleRow = useCallback((id: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  // Only this page is inspected: the list API has no "any result recorded" filter.
  const ffNotice =
    ffAnnouncedAt === undefined
      ? null
      : getFfResultsHiddenNotice({
          hasDecisions: items.some((app) => app.applicationCategory === "fully_funded" && app.fundingDecision),
          announcedAt: ffAnnouncedAt,
        });

  useEffect(() => {
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    if (page > totalPages) {
      void setFilters({ page: totalPages });
    }
  }, [page, pageSize, total, setFilters]);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const handleExport = useCallback(async () => {
    if (!resolvedBrandId) {
      setError("Export is unavailable because this program brand could not be resolved.");
      return;
    }

    if (hasInvalidDateRange) {
      setError("Start date must be on or before end date.");
      return;
    }

    setExporting(true);
    setError(null);
    try {
      await exportApplicationsExcel({
        ...toApplicationFilters(filters),
        brandId: resolvedBrandId,
        programId: resolvedProgramId,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to export participants.");
    } finally {
      setExporting(false);
    }
  }, [resolvedBrandId, resolvedProgramId, hasInvalidDateRange, filters]);

  return (
    <main className="space-y-4">
      <section className="rounded-xl border border-zinc-200 bg-white p-5 shadow-sm space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-zinc-100">
              <UsersIcon className="h-4 w-4 text-zinc-500" />
            </div>
            <div>
              <p className="text-[11px] font-medium uppercase tracking-wide text-zinc-400">Participants</p>
              <p className="text-xl font-bold text-zinc-900 leading-tight">{loading ? "—" : total.toLocaleString()}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
            <span>
              Showing {showingFrom}-{showingTo} of {total.toLocaleString()}
            </span>
            <button
              type="button"
              onClick={() => void fetchParticipants()}
              className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-2.5 py-1.5 font-medium text-zinc-600 hover:bg-zinc-50"
            >
              <ArrowPathIcon className="h-3.5 w-3.5" />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => void handleExport()}
              disabled={exporting || !resolvedBrandId}
              className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 font-medium text-emerald-700 disabled:cursor-not-allowed disabled:opacity-60 hover:bg-emerald-100"
            >
              <ArrowDownTrayIcon className="h-3.5 w-3.5" />
              {exporting ? "Exporting..." : "Export Excel"}
            </button>
            <EmailTheseLink programId={params.programId} filters={filters} />
          </div>
        </div>

        <ParticipantFilters
          programId={resolvedProgramId}
          values={filters}
          onChange={updateFilters}
          ffAnnounced
          resultCount={total}
          showListControls
        />
      </section>

      <section className="rounded-xl border border-zinc-200 bg-white p-5 shadow-sm">
        {ffNotice && (
          <div role="status" className="mb-3 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-4 py-3">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <p className="text-sm text-amber-800">{ffNotice}</p>
          </div>
        )}
        {canDecideFunding && (
          <FfResultBulkAction
            programId={resolvedProgramId}
            selectedIds={[...selectedIds]}
            onDone={() => void fetchParticipants()}
          />
        )}
        {error && <p className="mb-3 rounded-md bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p>}

        <div className="overflow-hidden rounded-md border border-zinc-200">
          <table className="min-w-full text-left text-[11px]">
            <thead className="bg-zinc-50 text-zinc-600">
              <tr>
                {canDecideFunding && (
                  <th className="w-8 px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label="Select all Fully Funded participants on this page"
                      checked={allSelected}
                      disabled={selectableIds.length === 0}
                      onChange={() => setSelectedIds(allSelected ? new Set() : new Set(selectableIds))}
                      className="h-3.5 w-3.5 rounded border-zinc-300"
                    />
                  </th>
                )}
                <th className="px-3 py-2 font-semibold">Participant</th>
                <th className="px-3 py-2 font-semibold">Country</th>
                <th className="px-3 py-2 font-semibold">Status</th>
                <th className="px-3 py-2 font-semibold">Reg. Payment</th>
                <th className="px-3 py-2 font-semibold">Prog. Payment</th>
                <th className="px-3 py-2 font-semibold">FF Result</th>
                <th className="px-3 py-2 font-semibold">Created At</th>
                <th className="px-3 py-2 font-semibold">Updated At</th>
                <th className="px-3 py-2 text-right font-semibold">Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr>
                  <td colSpan={canDecideFunding ? 10 : 9} className="px-3 py-6 text-center text-zinc-400">Loading…</td>
                </tr>
              )}
              {!loading && items.length === 0 && (
                <tr>
                  <td colSpan={canDecideFunding ? 10 : 9} className="px-3 py-2">
                    <EmptyState
                      title="No participants found"
                      description="Try adjusting the search, status, payment, country, or date filters."
                      className="py-10"
                    />
                  </td>
                </tr>
              )}
              {!loading && items.map((app, idx) => (
                <tr
                  key={app.id}
                  className={idx % 2 === 0 ? "bg-white" : "bg-zinc-50/60"}
                >
                  {canDecideFunding && (
                    <td className="px-3 py-2">
                      {app.applicationCategory === "fully_funded" && (
                        <input
                          type="checkbox"
                          aria-label={`Select ${app.participant?.fullName ?? "participant"}`}
                          checked={selectedIds.has(app.id)}
                          onChange={() => toggleRow(app.id)}
                          className="h-3.5 w-3.5 rounded border-zinc-300"
                        />
                      )}
                    </td>
                  )}
                  <td className="px-3 py-2">
                    <p className="font-medium text-zinc-900">{app.participant?.fullName ?? "—"}</p>
                    <p className="text-zinc-400">{app.participant?.email ?? ""}</p>
                  </td>
                  <td className="px-3 py-2 text-zinc-600">
                    {formatCountry(app.participant?.originCountry)}
                  </td>
                  <td className="px-3 py-2">
                    <span className={"rounded-full px-2 py-0.5 text-[10px] font-semibold " + (STATUS_BADGE[app.status] ?? "bg-zinc-100 text-zinc-600")}>
                      {STATUS_LABEL[app.status] ?? app.status}
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <span className={"rounded-full px-2 py-0.5 text-[10px] font-semibold " + (PAYMENT_BADGE[app.registrationPaymentStatus] ?? "bg-zinc-100 text-zinc-600")}>
                      {app.registrationPaymentStatus}
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <span className={"rounded-full px-2 py-0.5 text-[10px] font-semibold " + (PAYMENT_BADGE[app.programPaymentStatus] ?? "bg-zinc-100 text-zinc-600")}>
                      {app.programPaymentStatus}
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <FfResultBadge category={app.applicationCategory} decision={app.fundingDecision} />
                  </td>
                  <td className="px-3 py-2 text-zinc-500">
                    {formatDate(app.createdAt)}
                  </td>
                  <td className="px-3 py-2 text-zinc-500">
                    {formatDate(app.updatedAt)}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <RowActions
                      primary={[
                        {
                          label: "View",
                          icon: Eye,
                          href: `/programs/${params.programId}/participants/${app.participantId}`,
                        },
                      ]}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-zinc-500">
            Page {page} of {totalPages}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => void setFilters({ page: page - 1 })}
              className="rounded-md border border-zinc-200 px-2.5 py-1.5 text-[11px] font-medium text-zinc-600 disabled:opacity-40 hover:bg-zinc-50"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => void setFilters({ page: page + 1 })}
              className="rounded-md border border-zinc-200 px-2.5 py-1.5 text-[11px] font-medium text-zinc-600 disabled:opacity-40 hover:bg-zinc-50"
            >
              Next
            </button>
          </div>
        </div>
      </section>
    </main>
  );
}
