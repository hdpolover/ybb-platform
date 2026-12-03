// app/components/support/TicketProperties.test.tsx
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ProgramSupportTicketDetail } from "@/src/shared/api-client";
import { TicketProperties, buildAssigneeOptions } from "./TicketProperties";

const ticket: ProgramSupportTicketDetail = {
  id: "t1",
  ticketNumber: "TKT-001",
  category: "general",
  subCategory: null,
  subject: "Question",
  description: "hi",
  status: "open",
  priority: "normal",
  resolution: null,
  closedReason: null,
  assignedTo: null,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  resolvedAt: null,
  closedAt: null,
  participant: null,
  messages: [],
};

function setup(overrides: Partial<React.ComponentProps<typeof TicketProperties>> = {}) {
  const props = {
    ticket,
    assignees: [{ id: "a1", name: "Budi" }],
    adminId: "me",
    canWrite: true,
    isSavingStatus: false,
    onPriorityChange: vi.fn(),
    onAssigneeChange: vi.fn(),
    onStatusSave: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  render(<TicketProperties {...props} />);
  return props;
}

describe("TicketProperties status control", () => {
  it("does not save on change; only Update status saves", async () => {
    const props = setup();
    expect(screen.queryByRole("button", { name: "Update status" })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "resolved" } });
    expect(props.onStatusSave).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/Resolution note/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Resolution note/).tagName).toBe("INPUT");

    fireEvent.change(screen.getByLabelText(/Resolution note/), { target: { value: " fixed " } });
    fireEvent.click(screen.getByRole("button", { name: "Update status" }));
    await waitFor(() =>
      expect(props.onStatusSave).toHaveBeenCalledWith({ status: "resolved", resolution: "fixed" }),
    );
  });

  it("Cancel drops the pending status", () => {
    const props = setup();
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "closed" } });
    expect(screen.getByLabelText(/Close reason/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Status")).toHaveValue("open");
    expect(props.onStatusSave).not.toHaveBeenCalled();
  });

  it("shows only the buttons (no note field) for statuses without a note", () => {
    setup();
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "in_progress" } });
    expect(screen.getByRole("button", { name: "Update status" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("saves priority and assignee immediately", () => {
    const props = setup();
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "urgent" } });
    expect(props.onPriorityChange).toHaveBeenCalledWith("urgent");
    fireEvent.change(screen.getByLabelText("Assignee"), { target: { value: "me" } });
    expect(props.onAssigneeChange).toHaveBeenCalledWith("me");
  });

  it("disables every control for read-only admins", () => {
    setup({ canWrite: false });
    expect(screen.getByLabelText("Status")).toBeDisabled();
    expect(screen.getByLabelText("Priority")).toBeDisabled();
    expect(screen.getByLabelText("Assignee")).toBeDisabled();
  });
});

describe("buildAssigneeOptions", () => {
  it("puts Assign to me first and does not list the admin twice", () => {
    const options = buildAssigneeOptions([{ id: "me", name: "Me" }, { id: "a1", name: "Budi" }], "me", null);
    expect(options.map((o) => o.name)).toEqual(["Assign to me", "Budi"]);
  });

  it("keeps an assignee missing from /assignees selectable", () => {
    const options = buildAssigneeOptions([], "me", { id: "x", name: "Old Admin" });
    expect(options.map((o) => o.id)).toEqual(["me", "x"]);
  });
});
