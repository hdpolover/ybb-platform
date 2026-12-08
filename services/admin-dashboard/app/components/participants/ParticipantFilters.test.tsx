// services/admin-dashboard/app/components/participants/ParticipantFilters.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { createLoader } from "nuqs/server";
import { ParticipantFilters } from "./ParticipantFilters";
import { participantsFilterParsers, type ParticipantFilterValues } from "./participant-filters";

const listCategories = vi.fn();
vi.mock("@/src/shared/api-client", () => ({
  listParticipationCategories: (...args: unknown[]) => listCategories(...args),
}));

const values = (over: Partial<ParticipantFilterValues> = {}) =>
  ({ ...createLoader(participantsFilterParsers)(""), ...over }) as ParticipantFilterValues;

const renderFilters = (v: ParticipantFilterValues, ffAnnounced: boolean) =>
  render(<ParticipantFilters programId="p1" values={v} onChange={() => {}} ffAnnounced={ffAnnounced} />);

describe("ParticipantFilters", () => {
  it("disables the FF select and describes why with visible text", async () => {
    listCategories.mockResolvedValue([]);
    renderFilters(values(), false);
    fireEvent.click(screen.getByRole("button", { name: /Filters/ }));
    const select = screen.getByLabelText("FF result");
    expect(select).toBeDisabled();
    expect(select).toHaveAccessibleDescription("FF results aren't announced yet");
    await waitFor(() => expect(listCategories).toHaveBeenCalled());
  });

  it("enables the FF select without a hint once announced", async () => {
    listCategories.mockResolvedValue([]);
    renderFilters(values(), true);
    fireEvent.click(screen.getByRole("button", { name: /Filters/ }));
    expect(screen.getByLabelText("FF result")).toBeEnabled();
    expect(screen.queryByText("FF results aren't announced yet")).not.toBeInTheDocument();
    await waitFor(() => expect(listCategories).toHaveBeenCalled());
  });

  it("keeps an Unknown category option when the applied id is not in the loaded list", async () => {
    listCategories.mockResolvedValue([{ id: "c1", name: "Delegate" }]);
    renderFilters(values({ participationCategoryId: "gone" }), true);
    expect(await screen.findByRole("option", { name: "Unknown category" })).toBeInTheDocument();
    expect(screen.getByLabelText("Participation category")).toHaveValue("gone");
    expect(screen.getByText("Participation: Unknown category")).toBeInTheDocument();
  });
});
