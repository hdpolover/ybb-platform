// app/components/support/useTicketList.ts
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  getProgramSupportTicketCounts,
  listProgramSupportTickets,
  type ProgramSupportTicketCounts,
  type ProgramSupportTicketSummary,
} from "@/src/shared/api-client";
import { buildCountsQuery, buildListQuery, type TicketFilters } from "./filters";

/** One list request plus one counts request per filter change. Counts failing is not an error. */
export function useTicketList(programId: string | undefined, filters: TicketFilters) {
  const [tickets, setTickets] = useState<ProgramSupportTicketSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<ProgramSupportTicketCounts | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Loading is derived: the list is loading until it has loaded for the current filters.
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const latestRequest = useRef(0);

  const { search, status, priority, assignee, sort, page } = filters;
  const queryKey = JSON.stringify([programId, search, status, priority, assignee, sort, page]);

  const reload = useCallback(async () => {
    if (!programId) return;
    const requestId = ++latestRequest.current;
    const current = { search, status, priority, assignee, sort, page };
    const [listResult, countsResult] = await Promise.allSettled([
      listProgramSupportTickets(programId, buildListQuery(current)),
      getProgramSupportTicketCounts(programId, buildCountsQuery(current)),
    ]);
    if (requestId !== latestRequest.current) return; // a newer filter change superseded this one
    if (listResult.status === "fulfilled") {
      setTickets(listResult.value.data ?? []);
      setTotal(listResult.value.meta?.total ?? 0);
      setError(null);
    } else {
      setTickets([]);
      setTotal(0);
      setError(listResult.reason instanceof Error ? listResult.reason.message : "Failed to load support tickets.");
    }
    setCounts(countsResult.status === "fulfilled" ? countsResult.value : null);
    setLoadedKey(JSON.stringify([programId, search, status, priority, assignee, sort, page]));
  }, [programId, search, status, priority, assignee, sort, page]);

  useEffect(() => {
    // State is only set after the awaited requests resolve, never synchronously.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
  }, [reload]);

  /** Optimistic edit of one row. */
  const patchTicket = useCallback(
    (ticketId: string, patch: Partial<ProgramSupportTicketSummary>) =>
      setTickets((prev) => prev.map((t) => (t.id === ticketId ? { ...t, ...patch } : t))),
    [],
  );

  return { tickets, total, counts, isLoading: loadedKey !== queryKey, error, reload, patchTicket };
}
