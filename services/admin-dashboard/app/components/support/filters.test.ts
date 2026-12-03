// app/components/support/filters.test.ts
import { describe, expect, it } from "vitest";
import {
  buildCountsQuery,
  buildListQuery,
  hasNonDefaultFilters,
  withPageReset,
  type TicketFilters,
} from "./filters";

const base: TicketFilters = {
  search: "",
  status: "",
  priority: "",
  assignee: "",
  sort: "recent",
  page: 1,
};

describe("support ticket filter state", () => {
  it("omits defaults from the list query", () => {
    expect(buildListQuery(base)).toEqual({
      page: 1,
      limit: 20,
      status: undefined,
      priority: undefined,
      search: undefined,
      assignee: undefined,
      sort: undefined,
    });
  });

  it("sends assignee and sort when set", () => {
    const q = buildListQuery({ ...base, status: "open", assignee: "me", sort: "waiting", page: 3 });
    expect(q).toMatchObject({ page: 3, status: "open", assignee: "me", sort: "waiting" });
  });

  it("counts ignore status, sort and page", () => {
    const q = buildCountsQuery({ ...base, status: "open", sort: "waiting", page: 4, assignee: "unassigned", search: "visa" });
    expect(q).toEqual({ search: "visa", priority: undefined, assignee: "unassigned" });
  });

  it("flags non-default filters but not status or page", () => {
    expect(hasNonDefaultFilters({ ...base, status: "open", page: 2 })).toBe(false);
    expect(hasNonDefaultFilters({ ...base, sort: "waiting" })).toBe(true);
    expect(hasNonDefaultFilters({ ...base, assignee: "me" })).toBe(true);
    expect(hasNonDefaultFilters({ ...base, search: "x" })).toBe(true);
  });

  it("resets the page on any filter change", () => {
    expect(withPageReset({ assignee: "me" })).toEqual({ assignee: "me", page: null });
  });
});
