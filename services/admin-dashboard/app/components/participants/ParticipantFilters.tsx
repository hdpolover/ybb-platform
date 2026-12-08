// services/admin-dashboard/app/components/participants/ParticipantFilters.tsx
"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { listParticipationCategories, type ParticipationCategoryOption } from "@/src/shared/api-client";
import { Input } from "@/src/ui/input";
import { FilterSelect } from "@/src/ui/select";
import { FilterField } from "@/src/ui/filter-grid";
import { FilterPanel, type FilterPanelActiveFilter } from "@/src/ui/filter-panel";
import { formatDate } from "@/lib/utils";
import { DEFAULT_PAGE_SIZE, type ParticipantFilterValues } from "./participant-filters";

const STATUS_FILTERS = [
  { value: "", label: "All" },
  { value: "submitted", label: "Submitted" },
  { value: "under_review", label: "Under Review" },
  { value: "interview_scheduled", label: "Interview" },
  { value: "accepted", label: "Accepted" },
  { value: "rejected", label: "Rejected" },
  { value: "waitlisted", label: "Waitlisted" },
  { value: "draft", label: "Draft" },
  { value: "withdrawn", label: "Withdrawn" },
];

const CATEGORY_FILTERS = [
  { value: "", label: "All categories" },
  { value: "fully_funded", label: "Fully Funded" },
  { value: "self_funded", label: "Self Funded" },
];

const PAYMENT_STATUS_FILTERS = [
  { value: "", label: "All" },
  { value: "unpaid", label: "Unpaid" },
  { value: "paid", label: "Paid" },
  { value: "processing", label: "Processing" },
  { value: "failed", label: "Failed" },
  { value: "refunded", label: "Refunded" },
];

const FF_RESULT_FILTERS = [
  { value: "", label: "All" },
  { value: "awarded", label: "Awarded" },
  { value: "not_awarded", label: "Not awarded" },
  { value: "none", label: "No result" },
];

const SORT_BY_OPTIONS = [
  { value: "updatedAt", label: "Last Updated" },
  { value: "createdAt", label: "Created At" },
  { value: "submittedAt", label: "Submitted At" },
  { value: "participantName", label: "Participant Name" },
  { value: "country", label: "Country" },
  { value: "status", label: "Status" },
  { value: "registrationPaymentStatus", label: "Reg. Payment" },
  { value: "programPaymentStatus", label: "Prog. Payment" },
];

const SORT_ORDER_OPTIONS = [
  { value: "desc", label: "Descending" },
  { value: "asc", label: "Ascending" },
];

const FF_HINT_ID = "filter-ff-result-hint";

const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];

// A null value resets the field to its parser default (nuqs semantics).
export type ParticipantFilterPatch = { [K in keyof ParticipantFilterValues]?: ParticipantFilterValues[K] | null };

const RESET_ALL: ParticipantFilterPatch = {
  search: null, status: null, category: null, country: null, registrationPaymentStatus: null,
  programPaymentStatus: null, fundingDecision: null, participationCategoryId: null, sortBy: null,
  sortOrder: null, startDate: null, endDate: null, pageSize: null,
};

const labelOf = (options: { value: string; label: string }[], value: string) =>
  options.find((o) => o.value === value)?.label ?? value;

interface ParticipantFiltersProps {
  programId: string;
  values: ParticipantFilterValues;
  /** Receives only the changed keys; the caller decides how to persist them (and whether to reset paging). */
  onChange: (patch: ParticipantFilterPatch) => void;
  /**
   * false disables the FF result select (the composer cannot target results before they are announced).
   * The participant list passes true: admins may filter before announcement.
   */
  ffAnnounced: boolean;
  resultCount?: number;
  /** Sort order and page size; only meaningful on the list, not the composer. */
  showListControls?: boolean;
}

export function ParticipantFilters({
  programId,
  values,
  onChange,
  ffAnnounced,
  resultCount,
  showListControls = false,
}: ParticipantFiltersProps) {
  const [categories, setCategories] = useState<ParticipationCategoryOption[]>([]);
  // The program the current list was fetched for; stale until it matches programId.
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const categoriesLoaded = loadedFor === programId;
  useEffect(() => {
    if (!programId) return;
    let ignore = false; // a stale response for a previous program must not overwrite a newer one
    listParticipationCategories(programId)
      .then((rows) => !ignore && setCategories(rows))
      .catch(() => !ignore && setCategories([]))
      .finally(() => !ignore && setLoadedFor(programId));
    return () => {
      ignore = true;
    };
  }, [programId]);

  // Local input state so typing feels instant; synced to the URL-backed filter on a short debounce.
  const [searchInput, setSearchInput] = useState(values.search);
  const lastSyncedSearch = useRef(values.search);
  useEffect(() => {
    if (values.search !== lastSyncedSearch.current) {
      lastSyncedSearch.current = values.search;
      setSearchInput(values.search);
    }
  }, [values.search]);
  useEffect(() => {
    const handle = setTimeout(() => {
      if (searchInput !== values.search) {
        lastSyncedSearch.current = searchInput;
        onChange({ search: searchInput || null });
      }
    }, 400);
    return () => clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchInput]);

  // An applied id missing from the list (fetch failed, or the category is inactive) stays visible instead of reading as "All".
  const selectedCategoryMissing =
    categoriesLoaded && Boolean(values.participationCategoryId) && !categories.some((c) => c.id === values.participationCategoryId);
  const categoryName = (id: string) =>
    categories.find((c) => c.id === id)?.name ?? (categoriesLoaded ? "Unknown category" : "…");

  const activeFilters: FilterPanelActiveFilter[] = useMemo(() => {
    const chip = (key: keyof ParticipantFilterValues, label: string): FilterPanelActiveFilter => ({
      key,
      label,
      onRemove: () => onChange({ [key]: null }),
    });
    const v = values;
    return [
      v.status && chip("status", `Status: ${labelOf(STATUS_FILTERS, v.status)}`),
      v.category && chip("category", `Category: ${labelOf(CATEGORY_FILTERS, v.category)}`),
      v.country && chip("country", `Country: ${v.country}`),
      v.registrationPaymentStatus &&
        chip("registrationPaymentStatus", `Reg. Payment: ${labelOf(PAYMENT_STATUS_FILTERS, v.registrationPaymentStatus)}`),
      v.programPaymentStatus &&
        chip("programPaymentStatus", `Prog. Payment: ${labelOf(PAYMENT_STATUS_FILTERS, v.programPaymentStatus)}`),
      v.fundingDecision && chip("fundingDecision", `FF result: ${labelOf(FF_RESULT_FILTERS, v.fundingDecision)}`),
      v.participationCategoryId &&
        chip("participationCategoryId", `Participation: ${categoryName(v.participationCategoryId)}`),
      v.startDate && chip("startDate", `Applied from: ${formatDate(v.startDate)}`),
      v.endDate && chip("endDate", `Applied to: ${formatDate(v.endDate)}`),
    ].filter((c): c is FilterPanelActiveFilter => Boolean(c));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values, categories, categoriesLoaded, onChange]);

  const advancedFilterCount = activeFilters.filter((f) => f.key !== "status" && f.key !== "category").length;
  const hasActiveFilters =
    activeFilters.length > 0 ||
    Boolean(values.search) ||
    (showListControls &&
      (values.pageSize !== DEFAULT_PAGE_SIZE || values.sortBy !== "updatedAt" || values.sortOrder !== "desc"));

  const select = (key: keyof ParticipantFilterValues) => (e: React.ChangeEvent<HTMLSelectElement>) =>
    onChange({ [key]: e.target.value || null });

  return (
    <FilterPanel
      search={{ value: searchInput, onChange: setSearchInput, placeholder: "Search by name or email..." }}
      primary={
        <>
          <div className="w-40">
            <FilterSelect aria-label="Status" value={values.status} onChange={select("status")}>
              {STATUS_FILTERS.map((o) => (
                <option key={o.value || "all"} value={o.value}>{o.label}</option>
              ))}
            </FilterSelect>
          </div>
          <div className="w-48">
            <FilterSelect aria-label="Category" value={values.category} onChange={select("category")}>
              {CATEGORY_FILTERS.map((o) => (
                <option key={o.value || "all"} value={o.value}>{o.label}</option>
              ))}
            </FilterSelect>
          </div>
        </>
      }
      advancedCount={advancedFilterCount}
      activeFilters={activeFilters}
      resultCount={resultCount}
      onClear={() => {
        setSearchInput("");
        lastSyncedSearch.current = "";
        onChange(RESET_ALL);
      }}
      clearDisabled={!hasActiveFilters}
      advanced={
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(190px,1fr))]">
          <FilterField label="Country" htmlFor="filter-country">
            <Input
              id="filter-country"
              type="text"
              value={values.country}
              placeholder="e.g. Indonesia"
              onChange={(e) => onChange({ country: e.target.value || null })}
              className="h-10 text-sm"
            />
          </FilterField>
          <FilterField label="Reg. Payment" htmlFor="filter-reg-payment">
            <FilterSelect id="filter-reg-payment" value={values.registrationPaymentStatus} onChange={select("registrationPaymentStatus")}>
              {PAYMENT_STATUS_FILTERS.map((o) => (
                <option key={`reg-${o.value || "all"}`} value={o.value}>{o.label}</option>
              ))}
            </FilterSelect>
          </FilterField>
          <FilterField label="Prog. Payment" htmlFor="filter-prog-payment">
            <FilterSelect id="filter-prog-payment" value={values.programPaymentStatus} onChange={select("programPaymentStatus")}>
              {PAYMENT_STATUS_FILTERS.map((o) => (
                <option key={`prog-${o.value || "all"}`} value={o.value}>{o.label}</option>
              ))}
            </FilterSelect>
          </FilterField>
          <FilterField label="FF result" htmlFor="filter-ff-result">
            <FilterSelect
              id="filter-ff-result"
              value={values.fundingDecision}
              onChange={select("fundingDecision")}
              disabled={!ffAnnounced}
              aria-describedby={ffAnnounced ? undefined : FF_HINT_ID}
            >
              {FF_RESULT_FILTERS.map((o) => (
                <option key={o.value || "all"} value={o.value}>{o.label}</option>
              ))}
            </FilterSelect>
            {!ffAnnounced && (
              <p id={FF_HINT_ID} className="text-[11px] text-zinc-500">
                FF results aren&apos;t announced yet
              </p>
            )}
          </FilterField>
          <FilterField label="Participation category" htmlFor="filter-participation-category">
            <FilterSelect
              id="filter-participation-category"
              value={values.participationCategoryId}
              onChange={select("participationCategoryId")}
            >
              <option value="">All</option>
              {selectedCategoryMissing && <option value={values.participationCategoryId}>Unknown category</option>}
              {categories.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </FilterSelect>
          </FilterField>
          <FilterField label="Applied from" htmlFor="filter-start-date">
            <Input
              id="filter-start-date"
              type="date"
              value={values.startDate}
              max={values.endDate || undefined}
              onChange={(e) => onChange({ startDate: e.target.value || null })}
              className="h-10 text-sm"
            />
          </FilterField>
          <FilterField label="Applied to" htmlFor="filter-end-date">
            <Input
              id="filter-end-date"
              type="date"
              value={values.endDate}
              min={values.startDate || undefined}
              onChange={(e) => onChange({ endDate: e.target.value || null })}
              className="h-10 text-sm"
            />
          </FilterField>
          {showListControls && (
            <>
              <FilterField label="Sort by" htmlFor="filter-sort-by">
                <FilterSelect id="filter-sort-by" value={values.sortBy} onChange={select("sortBy")}>
                  {SORT_BY_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </FilterSelect>
              </FilterField>
              <FilterField label="Sort order" htmlFor="filter-sort-order">
                <FilterSelect id="filter-sort-order" value={values.sortOrder} onChange={select("sortOrder")}>
                  {SORT_ORDER_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </FilterSelect>
              </FilterField>
              <FilterField label="Page size" htmlFor="filter-page-size">
                <FilterSelect
                  id="filter-page-size"
                  value={values.pageSize}
                  onChange={(e) => onChange({ pageSize: Number(e.target.value) })}
                >
                  {PAGE_SIZE_OPTIONS.map((size) => (
                    <option key={size} value={size}>{size} / page</option>
                  ))}
                </FilterSelect>
              </FilterField>
            </>
          )}
        </div>
      }
    />
  );
}
