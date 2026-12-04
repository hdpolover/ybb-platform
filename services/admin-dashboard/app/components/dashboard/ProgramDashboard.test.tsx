// services/admin-dashboard/app/components/dashboard/ProgramDashboard.test.tsx
// The landing page must not fetch or render a widget whose API the admin may
// not read: a News Writer or an ambassadors:recap-only admin gets a quiet page,
// not 403s and broken cards.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import type { AdminProfile } from "@/app/contexts/AuthContext";

const api = vi.hoisted(() => ({
  getProgramDashboardAnalytics: vi.fn(),
  listProgramSupportTickets: vi.fn(),
  listApplications: vi.fn(),
  listProgramInvoices: vi.fn(),
  listProgramTimeline: vi.fn(),
}));
vi.mock("@/src/shared/api-client", () => api);
vi.mock("./sections/KPISection", () => ({ KPISection: () => null }));
vi.mock("@/app/components/program/NewEmailCampaignButton", () => ({ NewEmailCampaignButton: () => null }));

const auth = vi.hoisted(() => ({ value: {} as unknown }));
vi.mock("@/app/contexts/AuthContext", () => ({ useAuth: () => auth.value }));

import { ProgramDashboard } from "./ProgramDashboard";

const PROGRAM = "prog-1";

function signIn(permissions: string[], canAccessPlatform = false) {
  const profile = {
    permissions,
    customPermissions: [],
    assignedPrograms: [{ programId: PROGRAM, programSlug: "p", permissions: [] }],
    accessiblePrograms: [{ programId: PROGRAM, programSlug: "p", permissions: [] }],
  } as unknown as AdminProfile;
  auth.value = {
    adminProfile: profile,
    accessiblePrograms: profile.accessiblePrograms,
    accessConfig: { canAccessPlatform },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  api.getProgramDashboardAnalytics.mockResolvedValue({ kpis: null });
  api.listProgramSupportTickets.mockResolvedValue({ data: [], meta: { total: 0 } });
  api.listApplications.mockResolvedValue({ data: [], total: 0 });
  api.listProgramInvoices.mockResolvedValue({ data: [], summary: {}, metrics: {} });
  api.listProgramTimeline.mockResolvedValue([]);
});

describe("ProgramDashboard widget gating", () => {
  it.each([
    ["News Writer", ["program:read", "content:read", "content:write", "announcements:read", "announcements:write", "media:read", "media:write", "documents:read"]],
    ["Affiliate Recap", ["ambassadors:recap"]],
  ])("%s: no applicant, invoice or ticket call, no such card", async (_name, permissions) => {
    signIn(permissions);
    render(<ProgramDashboard selectedProgramId={PROGRAM} />);
    await waitFor(() => expect(api.listProgramTimeline).toHaveBeenCalled());

    expect(api.listApplications).not.toHaveBeenCalled();
    expect(api.listProgramInvoices).not.toHaveBeenCalled();
    expect(api.listProgramSupportTickets).not.toHaveBeenCalled();
    expect(screen.queryByText("Awaiting Review")).toBeNull();
    expect(screen.queryByText("Recent Registrations")).toBeNull();
    expect(screen.queryByText("Payments Needing Attention")).toBeNull();
    expect(screen.queryByText("Open Support Tickets")).toBeNull();
    expect(screen.getByText("Upcoming Milestones")).toBeInTheDocument();
  });

  it("Program Admin: applicants and invoices load, tickets do not (no support permission)", async () => {
    signIn(["program:read", "program:write", "applications:read", "participants:read", "payments:read"]);
    render(<ProgramDashboard selectedProgramId={PROGRAM} />);
    expect(await screen.findByText("Awaiting Review")).toBeInTheDocument();

    expect(screen.getByText("Payments Needing Attention")).toBeInTheDocument();
    expect(screen.getByText("Recent Registrations")).toBeInTheDocument();
    expect(api.listApplications).toHaveBeenCalled();
    expect(api.listProgramInvoices).toHaveBeenCalled();
    expect(api.listProgramSupportTickets).not.toHaveBeenCalled();
  });

  it("Reviewer: applicants load, invoices do not", async () => {
    signIn(["program:read", "applications:read", "review:read", "review:write"]);
    render(<ProgramDashboard selectedProgramId={PROGRAM} />);
    expect(await screen.findByText("Awaiting Review")).toBeInTheDocument();
    expect(api.listProgramInvoices).not.toHaveBeenCalled();
    expect(screen.queryByText("Payments Needing Attention")).toBeNull();
  });

  it("Customer Service: applicants, invoices and tickets all load", async () => {
    signIn(["program:read", "applications:read", "participants:read", "support:read", "support:write", "payments:read"]);
    render(<ProgramDashboard selectedProgramId={PROGRAM} />);
    expect(await screen.findByText("Open Support Tickets")).toBeInTheDocument();
    expect(api.listApplications).toHaveBeenCalled();
    expect(api.listProgramInvoices).toHaveBeenCalled();
    expect(api.listProgramSupportTickets).toHaveBeenCalled();
  });

  it("platform tier sees everything without holding a permission", async () => {
    signIn([], true);
    render(<ProgramDashboard selectedProgramId={PROGRAM} />);
    expect(await screen.findByText("Payments Needing Attention")).toBeInTheDocument();
    expect(api.listApplications).toHaveBeenCalled();
    expect(api.listProgramSupportTickets).toHaveBeenCalled();
  });
});
