// app/components/support/filters.ts
import { parseAsInteger, parseAsString, parseAsStringEnum } from "nuqs";
import type {
  ProgramSupportTicketPriority,
  ProgramSupportTicketSort,
  ProgramSupportTicketStatus,
} from "@/src/shared/api-client";
import { PRIORITY_OPTIONS, STATUS_OPTIONS } from "./types";

export const TICKETS_PAGE_SIZE = 20;
export const DEFAULT_SORT: ProgramSupportTicketSort = "recent";

// URL-persisted state (nuqs). `ticket` is the selected ticket id, written on select.
export const supportTicketsParsers = {
  search: parseAsString.withDefault("").withOptions({ clearOnDefault: true }),
  status: parseAsStringEnum(["", ...STATUS_OPTIONS]).withDefault("").withOptions({ clearOnDefault: true }),
  priority: parseAsStringEnum(["", ...PRIORITY_OPTIONS]).withDefault("").withOptions({ clearOnDefault: true }),
  assignee: parseAsString.withDefault("").withOptions({ clearOnDefault: true }),
  sort: parseAsStringEnum<ProgramSupportTicketSort>(["recent", "waiting"])
    .withDefault(DEFAULT_SORT)
    .withOptions({ clearOnDefault: true }),
  page: parseAsInteger.withDefault(1).withOptions({ clearOnDefault: true }),
  ticket: parseAsString,
};

export interface TicketFilters {
  search: string;
  status: ProgramSupportTicketStatus | "";
  priority: ProgramSupportTicketPriority | "";
  /** "", "me", "unassigned" or an admin UUID. */
  assignee: string;
  sort: ProgramSupportTicketSort;
  page: number;
}

export interface TicketListQuery {
  page: number;
  limit: number;
  status?: ProgramSupportTicketStatus;
  priority?: ProgramSupportTicketPriority;
  search?: string;
  assignee?: string;
  sort?: ProgramSupportTicketSort;
}

export interface TicketCountsQuery {
  search?: string;
  priority?: ProgramSupportTicketPriority;
  assignee?: string;
}

/** Query params for the list endpoint; defaults are omitted so the request stays minimal. */
export function buildListQuery(filters: TicketFilters, limit: number = TICKETS_PAGE_SIZE): TicketListQuery {
  return {
    page: filters.page,
    limit,
    status: filters.status || undefined,
    priority: filters.priority || undefined,
    search: filters.search || undefined,
    assignee: filters.assignee || undefined,
    sort: filters.sort === DEFAULT_SORT ? undefined : filters.sort,
  };
}

/** Counts ignore status (the tabs show every status) and sort/page. */
export function buildCountsQuery(filters: TicketFilters): TicketCountsQuery {
  return {
    search: filters.search || undefined,
    priority: filters.priority || undefined,
    assignee: filters.assignee || undefined,
  };
}

/** True when anything the "Clear" button resets is set. Status is a tab, not part of this. */
export function hasNonDefaultFilters(filters: TicketFilters): boolean {
  return Boolean(
    filters.search || filters.priority || filters.assignee || filters.sort !== DEFAULT_SORT,
  );
}

/** Any filter change goes back to the first page. */
export function withPageReset<T extends object>(patch: T): T & { page: null } {
  return { ...patch, page: null };
}
