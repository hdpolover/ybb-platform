// services/admin-dashboard/app/programs/[programId]/layout.test.tsx
// The nav badge fetches the open-ticket count; an admin without the support
// menu's permission would get a 403 on every program page, so it must not ask.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import type { AdminProfile } from "@/app/contexts/AuthContext";

const api = vi.hoisted(() => ({ listProgramSupportTickets: vi.fn() }));
vi.mock("@/src/shared/api-client", () => api);
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock("@/src/admin/admin-shell", () => ({
  AdminShell: ({ navSections, children }: { navSections: { items: { id: string; badgeCount?: number }[] }[]; children: React.ReactNode }) => (
    <div>
      <span data-testid="badge">
        {navSections.flatMap((s) => s.items).find((i) => i.id === "support-tickets")?.badgeCount ?? "none"}
      </span>
      {children}
    </div>
  ),
}));
vi.mock("../../components/navbar/ProgramSelect", () => ({ ProgramSelect: () => null }));
vi.mock("../../components/navbar/AccountMenu", () => ({ AccountMenu: () => null }));

const auth = vi.hoisted(() => ({ value: {} as unknown }));
vi.mock("../../contexts/AuthContext", () => ({ useAuth: () => auth.value }));
vi.mock("@/app/contexts/AuthContext", () => ({ useAuth: () => auth.value }));

import ProgramLayout from "./layout";

const PROGRAM = "6f1c2a40-8d3b-4a5e-9b7c-1d2e3f4a5b6c";
// `use(params)` reads a fulfilled thenable synchronously, so no Suspense is needed.
const params = Object.assign(Promise.resolve({ programId: PROGRAM }), {
  status: "fulfilled",
  value: { programId: PROGRAM },
});

function signIn(permissions: string[], canAccessPlatform = false) {
  const grant = { programId: PROGRAM, programSlug: "p", permissions: [] };
  const profile = { permissions, customPermissions: [], assignedPrograms: [grant], accessiblePrograms: [grant] } as unknown as AdminProfile;
  auth.value = {
    adminProfile: profile,
    accessiblePrograms: [grant],
    accessConfig: { canAccessPlatform },
    isLoading: false,
    isPlatformAdmin: canAccessPlatform,
  };
}

const renderLayout = () => render(<ProgramLayout params={params as never}>content</ProgramLayout>);

beforeEach(() => {
  vi.clearAllMocks();
  api.listProgramSupportTickets.mockResolvedValue({ data: [], meta: { total: 4 } });
});

describe("program layout open-ticket badge", () => {
  it.each([
    ["News Writer", ["program:read", "content:read", "content:write", "announcements:read", "announcements:write", "media:read", "media:write", "documents:read"]],
    ["Reviewer", ["program:read", "applications:read", "applications:write", "review:read", "review:write", "documents:read"]],
    ["Finance", ["program:read", "participants:read", "payments:read", "payments:write"]],
    ["Program Admin", ["program:read", "program:write", "applications:read", "applications:write", "participants:read", "participants:write", "payments:read", "documents:read", "announcements:read", "media:read"]],
    ["Affiliate Recap", ["ambassadors:recap"]],
  ])("%s: no ticket request", async (_name, permissions) => {
    signIn(permissions);
    renderLayout();
    expect(await screen.findByText("content")).toBeInTheDocument();
    expect(api.listProgramSupportTickets).not.toHaveBeenCalled();
  });

  it.each([
    ["Digital Marketing", ["participants:read", "participants:write", "support:write", "support:read", "payments:read"]],
    ["Customer Service", ["program:read", "applications:read", "participants:read", "support:read", "support:write", "payments:read", "support:impersonate"]],
  ])("%s: fetches the count and shows the badge", async (_name, permissions) => {
    signIn(permissions);
    renderLayout();
    await waitFor(() => expect(screen.getByTestId("badge")).toHaveTextContent("4"));
    expect(api.listProgramSupportTickets).toHaveBeenCalledWith(PROGRAM, { status: "open", limit: 1 });
  });

  it("platform tier fetches without holding a permission", async () => {
    signIn([], true);
    renderLayout();
    await waitFor(() => expect(api.listProgramSupportTickets).toHaveBeenCalled());
  });
});
