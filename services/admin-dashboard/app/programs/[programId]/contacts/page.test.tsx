// services/admin-dashboard/app/programs/[programId]/contacts/page.test.tsx
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Page from "./page";

const access = vi.hoisted(() => ({ value: false }));
vi.mock("@/app/hooks/useProgramWriteAccess", () => ({ useProgramWriteAccess: () => access.value }));
vi.mock("./ContactsView", () => ({ ContactsView: () => <div>contacts view</div> }));

// `use(params)` reads a fulfilled thenable synchronously, so no Suspense is needed (same as layout.test.tsx).
const params = Object.assign(Promise.resolve({ programId: "p1" }), { status: "fulfilled", value: { programId: "p1" } });
const renderPage = () => render(<Page params={params as never} />);

describe("partner contacts page gate", () => {
  beforeEach(() => {
    access.value = false;
  });

  it("shows the no-access empty state and does not mount the view without contacts:manage", async () => {
    renderPage();
    expect(await screen.findByText("You don't have access to partner contacts")).toBeTruthy();
    expect(screen.queryByText("contacts view")).toBeNull();
  });

  it("mounts the view with access", async () => {
    access.value = true;
    renderPage();
    expect(await screen.findByText("contacts view")).toBeTruthy();
  });
});
