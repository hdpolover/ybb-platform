// app/components/support/useTicketDetail.ts
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getProgramSupportTicket, type ProgramSupportTicketDetail } from "@/src/shared/api-client";

interface DetailState {
  id: string;
  ticket: ProgramSupportTicketDetail | null;
  error: string | null;
}

/** Loads the selected ticket. `refresh` re-reads it in place without blanking the pane. */
export function useTicketDetail(programId: string | undefined, ticketId: string | null) {
  const [state, setState] = useState<DetailState | null>(null);
  const latestRequest = useRef(0);

  const load = useCallback(async () => {
    if (!programId || !ticketId) return;
    const requestId = ++latestRequest.current;
    let next: DetailState;
    try {
      next = { id: ticketId, ticket: await getProgramSupportTicket(programId, ticketId), error: null };
    } catch (err) {
      next = { id: ticketId, ticket: null, error: err instanceof Error ? err.message : "Failed to load ticket." };
    }
    if (requestId === latestRequest.current) setState(next);
  }, [programId, ticketId]);

  useEffect(() => {
    // State is only set after the awaited requests resolve, never synchronously.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  // State from a previously selected ticket is ignored, so switching never flashes the old one.
  const current = state && state.id === ticketId ? state : null;

  const setTicket = useCallback(
    (update: (prev: ProgramSupportTicketDetail | null) => ProgramSupportTicketDetail | null) =>
      setState((prev) => (prev && prev.id === ticketId ? { ...prev, ticket: update(prev.ticket) } : prev)),
    [ticketId],
  );

  return {
    ticket: current?.ticket ?? null,
    error: current?.error ?? null,
    isLoading: ticketId !== null && current === null,
    setTicket,
    refresh: load,
  };
}
