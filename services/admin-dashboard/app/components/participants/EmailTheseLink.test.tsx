// services/admin-dashboard/app/components/participants/EmailTheseLink.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { createLoader } from "nuqs";
import { EmailTheseLink } from "./EmailTheseLink";
import { participantsFilterParsers } from "./participant-filters";

const canWrite = vi.fn(() => true);
vi.mock("@/app/hooks/useProgramWriteAccess", () => ({ useProgramWriteAccess: () => canWrite() }));

const filters = (query: string) => createLoader(participantsFilterParsers)(query);

describe("EmailTheseLink", () => {
  it("links to the composer carrying the active filters but not paging or sort", () => {
    canWrite.mockReturnValue(true);
    render(<EmailTheseLink programId="p1" filters={filters("?status=submitted&page=3&sortBy=country")} />);
    const href = screen.getByRole("link", { name: "Email these people" }).getAttribute("href");
    expect(href).toBe("/programs/p1/emails?compose=1&status=submitted");
  });

  it("has no trailing separator when no filter is set", () => {
    canWrite.mockReturnValue(true);
    render(<EmailTheseLink programId="p1" filters={filters("")} />);
    expect(screen.getByRole("link", { name: "Email these people" }).getAttribute("href")).toBe("/programs/p1/emails?compose=1");
  });

  it("renders nothing without write access", () => {
    canWrite.mockReturnValue(false);
    render(<EmailTheseLink programId="p1" filters={filters("?status=submitted")} />);
    expect(screen.queryByRole("link")).toBeNull();
  });
});
