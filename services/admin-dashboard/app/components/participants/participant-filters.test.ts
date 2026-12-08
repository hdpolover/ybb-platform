// services/admin-dashboard/app/components/participants/participant-filters.test.ts
import { describe, expect, it } from "vitest";
import { createLoader } from "nuqs/server";
import {
  participantsFilterParsers,
  toApplicationFilters,
  toQueryString,
  type ParticipantFilterValues,
} from "./participant-filters";

const values = (over: Partial<ParticipantFilterValues>) =>
  ({ ...createLoader(participantsFilterParsers)(""), ...over }) as ParticipantFilterValues;

describe("toApplicationFilters", () => {
  it("drops empty strings, page and sort", () => {
    expect(
      toApplicationFilters(values({ search: "", status: "submitted", page: 3, sortBy: "country", fundingDecision: "none" })),
    ).toEqual({ status: "submitted", fundingDecision: "none" });
  });

  it("keeps the new participation category filter", () => {
    expect(toApplicationFilters(values({ participationCategoryId: "c1", country: "ID" }))).toEqual({
      country: "ID",
      participationCategoryId: "c1",
    });
  });
});

describe("toQueryString", () => {
  it("round-trips through the parsers and leaves out page and sort", () => {
    const input = values({ status: "draft", fundingDecision: "awarded", participationCategoryId: "c1", page: 4, pageSize: 50 });
    const qs = toQueryString(input);
    expect(qs).not.toMatch(/page|sort/i);
    const back = createLoader(participantsFilterParsers)(qs);
    expect(back).toMatchObject({ status: "draft", fundingDecision: "awarded", participationCategoryId: "c1", page: 1 });
  });

  it("is empty when no filter is set", () => {
    expect(toQueryString(values({}))).toBe("");
  });
});
