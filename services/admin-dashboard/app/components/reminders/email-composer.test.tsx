// app/components/reminders/email-composer.test.tsx
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ApiError } from "@/src/shared/api-client";
import { EmailComposer } from "./EmailComposer";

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

function renderComposer(ffAnnounced = true) {
  render(<EmailComposer programId="p1" ffAnnounced={ffAnnounced} onClose={vi.fn()} onSaved={onSaved} />);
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
});
