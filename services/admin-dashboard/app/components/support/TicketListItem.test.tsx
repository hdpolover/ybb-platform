// app/components/support/TicketListItem.test.tsx
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { TooltipProvider } from "@/src/ui/tooltip";
import type { ProgramSupportTicketSummary } from "@/src/shared/api-client";
import { TicketListItem } from "./TicketListItem";

const now = new Date().toISOString();

// Mirrors an old-API item: none of the new optional fields.
const base: ProgramSupportTicketSummary = {
  id: "t1",
  ticketNumber: "TKT-001",
  category: "general",
  subCategory: null,
  subject: "Visa letter question",
  status: "open",
  priority: "normal",
  createdAt: now,
  updatedAt: now,
  lastMessageAt: now,
  participant: { id: "p1", fullName: "Ayu Lestari", email: "ayu@example.com" },
};

function renderRow(ticket: Partial<ProgramSupportTicketSummary>, showStatus = false) {
  return render(
    <TooltipProvider>
      <TicketListItem
        ticket={{ ...base, ...ticket }}
        isSelected={false}
        showStatus={showStatus}
        onSelect={vi.fn()}
      />
    </TooltipProvider>,
  );
}

describe("TicketListItem", () => {
  it("tolerates an item without the new fields", () => {
    renderRow({});
    expect(screen.getByText("Visa letter question")).toBeInTheDocument();
    expect(screen.queryByText("Awaiting reply")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Pinned")).not.toBeInTheDocument();
  });

  it("marks awaiting-reply only when awaitingReply is true", () => {
    renderRow({ awaitingReply: true });
    expect(screen.getByText("Awaiting reply")).toBeInTheDocument();
  });

  it("shows the pin only when pinned", () => {
    renderRow({ isPinned: true });
    expect(screen.getByLabelText("Pinned")).toBeInTheDocument();
  });

  it("prefixes admin previews with Support:", () => {
    const { unmount } = renderRow({ lastMessage: { preview: "On it", isFromAdmin: true, createdAt: now } });
    expect(screen.getByText("Support: On it")).toBeInTheDocument();
    unmount();
    renderRow({ lastMessage: { preview: "Thanks", isFromAdmin: false, createdAt: now } });
    expect(screen.getByText("Thanks")).toBeInTheDocument();
  });

  it("shows the status badge only when asked (All tab)", () => {
    const { unmount } = renderRow({}, false);
    expect(screen.queryByText("Open")).not.toBeInTheDocument();
    unmount();
    renderRow({}, true);
    expect(screen.getByText("Open")).toBeInTheDocument();
  });

  it("does not show the ticket number in the row", () => {
    renderRow({});
    expect(screen.queryByText("TKT-001")).not.toBeInTheDocument();
  });

  it("makes the row the positioning context for its screen-reader text", () => {
    renderRow({ awaitingReply: true });
    // An sr-only span is absolutely positioned; without a positioned ancestor it stretches the page.
    expect(screen.getByRole("button")).toHaveClass("relative");
  });

  it("shows priority only for high and urgent, and the assignee initials", () => {
    const { unmount } = renderRow({ priority: "normal" });
    expect(screen.queryByText("Normal")).not.toBeInTheDocument();
    unmount();
    renderRow({ priority: "urgent", assignee: { id: "a1", name: "Budi Santoso" } });
    expect(screen.getByText("Urgent")).toBeInTheDocument();
    expect(screen.getByLabelText("Assigned to Budi Santoso")).toHaveTextContent("BS");
  });
});
