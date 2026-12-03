// app/components/support/useSupportFilters.ts
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryStates } from "nuqs";
import {
  hasNonDefaultFilters,
  supportTicketsParsers,
  withPageReset,
  type TicketFilters,
} from "./filters";

const SEARCH_DEBOUNCE_MS = 400;

type FilterPatch = Partial<Omit<TicketFilters, "page" | "search">>;

/** URL-backed filter state plus the debounced search box and the selected ticket id. */
export function useSupportFilters() {
  const [state, setState] = useQueryStates(supportTicketsParsers);
  const { ticket: selectedId, ...filters } = state;

  // Local input so typing is instant; the URL (and the refetch) only follows after the debounce.
  const [searchInput, setSearchInput] = useState(filters.search);
  const lastSyncedSearch = useRef(filters.search);

  useEffect(() => {
    if (filters.search !== lastSyncedSearch.current) {
      lastSyncedSearch.current = filters.search;
      setSearchInput(filters.search);
    }
  }, [filters.search]);

  useEffect(() => {
    const handle = setTimeout(() => {
      if (searchInput !== filters.search) {
        lastSyncedSearch.current = searchInput;
        void setState(withPageReset({ search: searchInput || null }));
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchInput]);

  const updateFilters = useCallback(
    (patch: FilterPatch) => {
      const nullable = Object.fromEntries(
        Object.entries(patch).map(([key, value]) => [key, value === "" ? null : value]),
      );
      void setState(withPageReset(nullable));
    },
    [setState],
  );

  const setPage = useCallback((page: number) => void setState({ page }), [setState]);

  const clearFilters = useCallback(
    (options: { includeStatus?: boolean } = {}) => {
      setSearchInput("");
      lastSyncedSearch.current = "";
      void setState(
        withPageReset({
          search: null,
          priority: null,
          assignee: null,
          sort: null,
          ...(options.includeStatus ? { status: null } : {}),
        }),
      );
    },
    [setState],
  );

  // push, so the browser Back button returns from a ticket to the list on small screens.
  const selectTicket = useCallback(
    (id: string | null) => void setState({ ticket: id }, { history: "push" }),
    [setState],
  );

  return {
    filters: filters as TicketFilters,
    selectedId,
    searchInput,
    setSearchInput,
    updateFilters,
    setPage,
    clearFilters,
    selectTicket,
    showClear: hasNonDefaultFilters(filters as TicketFilters),
  };
}
