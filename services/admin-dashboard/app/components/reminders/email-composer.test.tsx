// app/components/reminders/email-composer.test.tsx
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ApiError } from "@/src/shared/api-client";
import { EmailComposer } from "./EmailComposer";
import { defaultScheduleInputValue } from "./wib-time";

const api = vi.hoisted(() => ({
  audience: vi.fn(),
  preview: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@/src/shared/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/shared/api-client")>()),
  getReminderAudience: api.audience,
  previewParticipantReminder: api.preview,
  createParticipantReminder: api.create,
  updateParticipantReminder: api.update,
  listParticipationCategories: vi.fn().mockResolvedValue([]),
  uploadProgramAnnouncementAsset: vi.fn(),
}));
vi.mock("@/app/contexts/AuthContext", () => ({
  useAuth: () => ({ accessiblePrograms: [{ programId: "p1", brandId: "b1" }], adminProfile: { userId: "u1" } }),
}));
vi.mock("@/src/admin/components/rich-text-editor", () => ({
  RichTextEditor: ({ content, onChange }: { content: string; onChange: (v: string) => void }) => (
    <textarea aria-label="Message" value={content} onChange={(e) => onChange(e.target.value)} />
  ),
}));

const audienceOf = (count: number) => ({ count, listLimit: 50, members: [], preview: null });
const onSaved = vi.fn();

function renderComposer(ffAnnounced = true, props: Partial<React.ComponentProps<typeof EmailComposer>> = {}) {
  const onClose = vi.fn();
  render(<EmailComposer programId="p1" ffAnnounced={ffAnnounced} onClose={onClose} onSaved={onSaved} {...props} />);
  return onClose;
}

/** Wait for the debounced audience, then walk steps 1 and 2 to the Send step. */
async function goToSendStep() {
  await screen.findByText(/^[\d,]+ recipients?$/, undefined, { timeout: 2000 });
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Hello" } });
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "<p>Hi</p>" } });
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
}

describe("EmailComposer", () => {
  beforeEach(() => vi.clearAllMocks());

  it("shows All applicants when no filter is set", async () => {
    api.audience.mockResolvedValue(audienceOf(12));
    renderComposer();
    expect(screen.getByText("All applicants")).toBeInTheDocument();
    expect(await screen.findByText("12 recipients", undefined, { timeout: 2000 })).toBeInTheDocument();
    expect(api.audience).toHaveBeenCalledWith("p1", {});
  });

  it("keeps Send disabled for more than 1,000 recipients until the list is confirmed", async () => {
    api.audience.mockResolvedValue(audienceOf(1500));
    renderComposer();
    await goToSendStep();
    const send = screen.getByRole("button", { name: /schedule email|send now/i });
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByLabelText("I've checked the recipient list"));
    expect(send).toBeEnabled();
  });

  it("does not ask for confirmation at exactly 1,000", async () => {
    api.audience.mockResolvedValue(audienceOf(1000));
    renderComposer();
    await goToSendStep();
    expect(screen.getByRole("button", { name: /schedule email|send now/i })).toBeEnabled();
    expect(screen.queryByLabelText("I've checked the recipient list")).not.toBeInTheDocument();
  });

  it("blocks sending over the 20,000 cap", async () => {
    api.audience.mockResolvedValue(audienceOf(20001));
    renderComposer();
    await goToSendStep();
    expect(screen.getByText(/over the 20,000 limit/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /schedule email|send now/i })).toBeDisabled();
  });

  it("returns to step 1 with the new count when the audience changed (409)", async () => {
    api.audience.mockResolvedValue(audienceOf(300));
    api.create.mockRejectedValue(new ApiError("changed", 409, "AUDIENCE_CHANGED", undefined, undefined, 320));
    renderComposer();
    await goToSendStep();
    fireEvent.click(screen.getByLabelText("Send now"));
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(
      await screen.findByText("The recipient list changed to 320 people. Review it and confirm again."),
    ).toBeInTheDocument();
    expect(screen.getByText("All applicants")).toBeInTheDocument();
    expect(api.create).toHaveBeenCalledWith("p1", expect.objectContaining({ sendNow: true, expectedCount: 300 }));
  });

  it("shows the server message for other 409s and stays on the Send step", async () => {
    api.audience.mockResolvedValue(audienceOf(300));
    api.create.mockRejectedValue(new ApiError("This email is already sending.", 409));
    renderComposer();
    await goToSendStep();
    fireEvent.click(screen.getByRole("button", { name: /schedule email|send now/i }));
    await waitFor(() => expect(api.create).toHaveBeenCalled());
    expect(screen.queryByText(/recipient list changed/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /schedule email|send now/i })).toBeInTheDocument();
  });

  it("disables the FF filter with a visible hint while results are not announced", async () => {
    api.audience.mockResolvedValue(audienceOf(1));
    renderComposer(false);
    fireEvent.click(screen.getByRole("button", { name: /Filters/ }));
    expect(screen.getByLabelText("FF result")).toBeDisabled();
    expect(screen.getByText("FF results aren't announced yet")).toBeInTheDocument();
    await waitFor(() => expect(api.audience).toHaveBeenCalled());
  });

  it("ignores Escape while a save is in flight", async () => {
    api.audience.mockResolvedValue(audienceOf(300));
    api.create.mockReturnValue(new Promise(() => {}));
    const onClose = renderComposer();
    await goToSendStep();
    fireEvent.click(screen.getByRole("button", { name: /schedule email|send now/i }));
    await waitFor(() => expect(api.create).toHaveBeenCalled());
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("offers the default send time when a failed email's old time is in the past", async () => {
    api.audience.mockResolvedValue(audienceOf(5));
    const reminder = { id: "r1", subject: "S", body: "<p>B</p>", filters: {}, scheduledAt: "2020-01-01T01:00:00Z", status: "failed" };
    renderComposer(true, { reminder: reminder as never, startStep: 2 });
    expect(await screen.findByLabelText("Send time (WIB)", undefined, { timeout: 2000 })).toHaveValue(defaultScheduleInputValue());
  });

  it("shows a counting state, then an error with Retry, instead of 0 recipients", async () => {
    api.audience.mockRejectedValue(new Error("boom"));
    renderComposer(true, { startStep: 2 });
    expect(screen.getByText("Counting recipients…")).toBeInTheDocument();
    expect(await screen.findByText(/Could not count the recipients: boom/, undefined, { timeout: 2000 })).toBeInTheDocument();
    expect(screen.queryByText("0 recipients")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(api.audience).toHaveBeenCalledTimes(2), { timeout: 2000 });
  });

  it("does not lose a pending search when Next is clicked before the debounce fires", async () => {
    vi.useFakeTimers();
    try {
      api.audience.mockResolvedValue(audienceOf(300));
      renderComposer();
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(api.audience).toHaveBeenCalledTimes(1);

      fireEvent.change(screen.getByPlaceholderText("Search by name or email..."), { target: { value: "ayu" } });
      fireEvent.click(screen.getByRole("button", { name: "Next" }));
      fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Hello" } });
      fireEvent.change(screen.getByLabelText("Message"), { target: { value: "<p>Hi</p>" } });
      fireEvent.click(screen.getByRole("button", { name: "Next" }));

      await act(() => vi.advanceTimersByTimeAsync(400)); // search debounce fires on the hidden step
      expect(screen.getByText("Counting recipients…")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /schedule email|send now/i })).toBeDisabled();

      await act(() => vi.advanceTimersByTimeAsync(400));
      expect(api.audience).toHaveBeenLastCalledWith("p1", expect.objectContaining({ search: "ayu" }));
      expect(screen.getByRole("button", { name: /schedule email|send now/i })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says no one matches and keeps Send disabled at 0 recipients", async () => {
    api.audience.mockResolvedValue(audienceOf(0));
    renderComposer();
    await screen.findByText("0 recipients", undefined, { timeout: 2000 });
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Hello" } });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "<p>Hi</p>" } });
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("No one matches these filters.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /schedule email|send now/i })).toBeDisabled();
  });

  it("clears the server preview when the text changes and disables Preview when empty", async () => {
    api.audience.mockResolvedValue(audienceOf(5));
    api.preview.mockResolvedValue({ preview: { subject: "Subject for Ayu", body: "<p>Body for Ayu</p>" } });
    renderComposer(true, { startStep: 1 });
    const previewBtn = screen.getByRole("button", { name: "Preview with real data" });
    expect(previewBtn).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Hello" } });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "<p>Hi</p>" } });
    fireEvent.click(previewBtn);
    expect(await screen.findByText("Subject for Ayu")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Hello again" } });
    expect(screen.queryByText("Subject for Ayu")).not.toBeInTheDocument();
  });

  it("sends the same clientRequestId on a retry of the same session, and none on update", async () => {
    api.audience.mockResolvedValue(audienceOf(300));
    api.create.mockRejectedValueOnce(new Error("network")).mockResolvedValue({});
    renderComposer();
    await goToSendStep();
    const send = screen.getByRole("button", { name: /schedule email|send now/i });
    fireEvent.click(send);
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole("button", { name: /schedule email|send now/i }));
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2));

    const [first, second] = api.create.mock.calls.map((call) => call[1].clientRequestId);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).toBe(first);
  });

  it("does not send clientRequestId when editing", async () => {
    api.audience.mockResolvedValue(audienceOf(300));
    api.update.mockResolvedValue({});
    const reminder = { id: "r1", subject: "S", body: "<p>B</p>", filters: {}, scheduledAt: null, status: "draft" };
    renderComposer(true, { reminder: reminder as never, startStep: 2 });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() => expect(api.update).toHaveBeenCalled());
    expect(api.update.mock.calls[0][2]).not.toHaveProperty("clientRequestId");
  });

  it("keeps Preview disabled when the editor was emptied to <p></p>", () => {
    renderComposer(true, { startStep: 1 });
    fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Hello" } });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "<p></p>" } });
    expect(screen.getByRole("button", { name: "Preview with real data" })).toBeDisabled();
  });
});
