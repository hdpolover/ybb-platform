// app/components/reminders/reminder-delivery-dialog.test.tsx
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ParticipantReminder, ParticipantReminderDetail } from "@/src/shared/api-client";
import { EmailsTable } from "./EmailsTable";
import { ReminderDeliveryDialog } from "./ReminderDeliveryDialog";

const api = vi.hoisted(() => ({ recipients: vi.fn() }));
vi.mock("@/src/shared/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/shared/api-client")>()),
  listParticipantReminderRecipients: api.recipients,
}));

const detail = {
  id: "r1",
  subject: "Hello",
  hasSendLog: true,
  audienceCount: 120,
  sentAt: "2026-12-08T01:00:00Z",
  dispatchedAt: "2026-12-08T01:00:00Z",
  summary: { total: 120, queued: 0, pending: 0, sent: 118, failed: 2, cancelled: 0 },
} as unknown as ParticipantReminderDetail;

const send = (n: number, status = "sent") => ({
  participantId: `p${n}`, participantName: `Person ${n}`, email: `p${n}@x.test`, status,
  providerMessageId: null, errorMessage: null, attemptCount: 1, sentAt: null,
});
const pageOf = (rows: unknown[], page: number, total: number) => ({ data: rows, meta: { total, page, limit: 50, totalPages: Math.ceil(total / 50) } });

describe("ReminderDeliveryDialog", () => {
  beforeEach(() => vi.clearAllMocks());

  it("loads one page at a time and requests the next page", async () => {
    api.recipients.mockImplementation((_p, _id, { page }) => Promise.resolve(pageOf([send(page)], page, 120)));
    render(<ReminderDeliveryDialog programId="p1" delivery={detail} onClose={vi.fn()} />);

    expect(await screen.findByText("Person 1")).toBeInTheDocument();
    expect(api.recipients).toHaveBeenCalledWith("p1", "r1", { page: 1, limit: 50, status: undefined });

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Person 2")).toBeInTheDocument();
    expect(api.recipients).toHaveBeenLastCalledWith("p1", "r1", { page: 2, limit: 50, status: undefined });
  });

  it("filtering by status refetches from page 1 with that status", async () => {
    api.recipients.mockImplementation((_p, _id, { page, status }) =>
      Promise.resolve(pageOf([send(page, status ?? "sent")], page, 120)),
    );
    render(<ReminderDeliveryDialog programId="p1" delivery={detail} onClose={vi.fn()} />);
    await screen.findByText("Person 1");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Person 2");

    fireEvent.change(screen.getByLabelText("Delivery status"), { target: { value: "failed" } });

    await waitFor(() =>
      expect(api.recipients).toHaveBeenLastCalledWith("p1", "r1", { page: 1, limit: 50, status: "failed" }),
    );
    expect(await screen.findByText("Person 1")).toBeInTheDocument();
  });

  it("shows the API error instead of an empty table", async () => {
    api.recipients.mockRejectedValue(new Error("boom"));
    render(<ReminderDeliveryDialog programId="p1" delivery={detail} onClose={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("boom");
  });
});

describe("EmailsTable author column", () => {
  it("shows the author name, or a dash when the admin is gone", () => {
    const base = { status: "draft", filters: {}, summary: { total: 0 }, scheduledAt: null, audienceCount: null };
    const reminders = [
      { ...base, id: "a", subject: "A", createdBy: { id: "u1", name: "Ada Admin" } },
      { ...base, id: "b", subject: "B", createdBy: null },
    ] as unknown as ParticipantReminder[];
    render(
      <EmailsTable reminders={reminders} canWrite={false} onEdit={vi.fn()} onReschedule={vi.fn()} onCancel={vi.fn()} onViewDelivery={vi.fn()} />,
    );
    expect(screen.getByRole("columnheader", { name: "Author" })).toBeInTheDocument();
    expect(screen.getByText("Ada Admin")).toBeInTheDocument();
  });
});
