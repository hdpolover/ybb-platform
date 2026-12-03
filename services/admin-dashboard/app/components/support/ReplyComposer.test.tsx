// app/components/support/ReplyComposer.test.tsx
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ReplyComposer } from "./ReplyComposer";

function type(text: string) {
  fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
}

describe("ReplyComposer", () => {
  it("keeps the draft when onSend rejects", async () => {
    const onSend = vi.fn().mockRejectedValue(new Error("boom"));
    render(<ReplyComposer onSend={onSend} />);
    type("hello there");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    expect(screen.getByRole("textbox")).toHaveValue("hello there");
  });

  it("clears the draft when onSend resolves", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<ReplyComposer onSend={onSend} />);
    type("hello there");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue(""));
    expect(onSend).toHaveBeenCalledWith({
      message: "hello there",
      isInternalNote: false,
      files: [],
      closeAfter: false,
    });
  });

  it("Send & close asks the parent to close after the reply", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<ReplyComposer onSend={onSend} />);
    type("done");
    fireEvent.click(screen.getByRole("button", { name: "Send & close" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ closeAfter: true })));
  });

  it("hides Send & close in note mode and relabels the button", () => {
    render(<ReplyComposer onSend={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Send & close" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Internal note" }));
    expect(screen.queryByRole("button", { name: "Send & close" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add note" })).toBeInTheDocument();
  });

  it("sends on Ctrl+Enter", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<ReplyComposer onSend={onSend} />);
    type("quick");
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  });
});
