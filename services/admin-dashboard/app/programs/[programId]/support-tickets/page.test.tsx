// services/admin-dashboard/app/programs/[programId]/support-tickets/page.test.tsx
// Opening /support-tickets by URL without the support menu's permission must
// show the notice and fire no ticket request (the API would answer 403).
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { TooltipProvider } from "@/src/ui/tooltip";
import type { AdminProfile } from "@/app/contexts/AuthContext";

const api = vi.hoisted(() => ({
  listProgramSupportTickets: vi.fn(),
  getProgramSupportTicketCounts: vi.fn(),
  getProgramSupportTicket: vi.fn(),
  listProgramSupportTicketAssignees: vi.fn(),
  replyProgramSupportTicket: vi.fn(),
  updateProgramSupportTicket: vi.fn(),
  deleteProgramSupportTicket: vi.fn(),
  uploadFileViaPresignedUrl: vi.fn(),
}));
vi.mock("@/src/shared/api-client", () => api);
vi.mock("next/navigation", () => ({ useParams: () => ({ programId: "prog-1" }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/app/components/support/useSupportFilters", () => ({
  useSupportFilters: () => ({
    filters: { status: "", page: 1 },
    selectedId: null,
    searchInput: "",
    setSearchInput: vi.fn(),
    updateFilters: vi.fn(),
    setPage: vi.fn(),
    clearFilters: vi.fn(),
    selectTicket: vi.fn(),
    showClear: false,
  }),
}));

const auth = vi.hoisted(() => ({ value: {} as unknown }));
vi.mock("@/app/contexts/AuthContext", () => ({ useAuth: () => auth.value }));

import SupportTicketsPage from "./page";

function signIn(permissions: string[]) {
  const grant = { programId: "prog-1", programSlug: "p", programName: "P", permissions: [] };
  const profile = { permissions, customPermissions: [], assignedPrograms: [grant], accessiblePrograms: [grant] } as unknown as AdminProfile;
  auth.value = {
    adminProfile: profile,
    accessiblePrograms: [grant],
    assignedPrograms: [grant],
    accessConfig: { canAccessPlatform: false, isSuperAdmin: false },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  api.listProgramSupportTickets.mockResolvedValue({ data: [], meta: { total: 0 } });
  api.getProgramSupportTicketCounts.mockResolvedValue({ all: 0, open: 0, in_progress: 0, waiting_response: 0, resolved: 0, closed: 0 });
  api.listProgramSupportTicketAssignees.mockResolvedValue([]);
});

describe("support tickets page", () => {
  it("a News Writer opening the URL gets the notice and no ticket request", () => {
    signIn(["program:read", "content:read", "content:write", "announcements:read", "media:read"]);
    render(<SupportTicketsPage />);
    expect(screen.getByText(/do not have permission to view support tickets/i)).toBeInTheDocument();
    expect(api.listProgramSupportTickets).not.toHaveBeenCalled();
    expect(api.getProgramSupportTicketCounts).not.toHaveBeenCalled();
    expect(api.listProgramSupportTicketAssignees).not.toHaveBeenCalled();
  });

  it("an admin holding support:read loads the inbox", () => {
    signIn(["support:read"]);
    render(<TooltipProvider><SupportTicketsPage /></TooltipProvider>);
    expect(screen.queryByText(/do not have permission/i)).toBeNull();
    expect(api.listProgramSupportTickets).toHaveBeenCalled();
    expect(api.listProgramSupportTicketAssignees).toHaveBeenCalled();
  });
});
