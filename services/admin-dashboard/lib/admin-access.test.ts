// services/admin-dashboard/lib/admin-access.test.ts
import { describe, expect, it } from "vitest";
import type { AdminProfile } from "@/app/contexts/AuthContext";
import {
  buildPermissionSet,
  getRequiredPermissionsForMenuItem,
  hasRequiredPermissions,
  programReadPermissions,
  programWritePermissions,
} from "./admin-access";

// Prod role permission sets (admin_roles, 2026-11-19). The API enforces the
// same programWritePermissions; this pins which controls each role is offered.
const ROLES: Record<string, string[]> = {
  newsWriter: ["program:read", "content:read", "content:write", "announcements:read", "announcements:write", "media:read", "media:write", "documents:read"],
  digitalMarketing: ["participants:read", "participants:write", "support:write", "support:read", "payments:read", "announcements:read", "media:write"],
  reviewer: ["program:read", "applications:read", "applications:write", "review:read", "review:write", "documents:read"],
  programAdmin: ["program:read", "program:write", "applications:read", "applications:write", "participants:read", "participants:write", "payments:read", "documents:read", "announcements:read", "media:read"],
  affiliateRecap: ["ambassadors:recap"],
  partnerContacts: ["contacts:manage"],
  programWriter: ["program:write"],
};

const can = (role: string, action: keyof typeof programWritePermissions) =>
  hasRequiredPermissions(new Set(ROLES[role]), programWritePermissions[action]);

describe("programWritePermissions against prod roles", () => {
  it.each([
    ["newsWriter", "announcements", true],
    ["digitalMarketing", "announcements", false],
    ["programAdmin", "announcements", true],
    ["digitalMarketing", "payments", false],
    ["programAdmin", "payments", false],
    ["digitalMarketing", "resendReceipt", true],
    ["digitalMarketing", "applicationEdit", false],
    ["reviewer", "applicationEdit", true],
    ["programAdmin", "applicationSubmit", true],
    ["digitalMarketing", "applicationSubmit", false],
    ["newsWriter", "content", true],
    ["newsWriter", "media", true],
    ["newsWriter", "gallery", true],
    // LOA documents are official documents: a News Writer no longer releases or signs them.
    ["newsWriter", "documents", false],
    ["programAdmin", "documents", true],
    ["digitalMarketing", "support", true],
    ["newsWriter", "support", false],
    ["reviewer", "support", false],
    ["programAdmin", "support", false],
    ["programAdmin", "resendReceipt", true],
    ["newsWriter", "programConfig", false],
    ["newsWriter", "ambassadors", false],
    ["newsWriter", "reminders", false],
    ["digitalMarketing", "media", true],
    ["digitalMarketing", "gallery", true],
    ["digitalMarketing", "content", false],
    ["digitalMarketing", "documents", false],
    ["digitalMarketing", "ambassadors", true],
    ["digitalMarketing", "reminders", true],
    ["digitalMarketing", "paymentHelp", true],
    ["digitalMarketing", "programPaymentConfig", false],
    ["digitalMarketing", "fundingDecision", false],
    ["reviewer", "fundingDecision", true],
    // The submission form is program configuration: reviewers work submissions, not the form.
    ["reviewer", "submissionForm", false],
    ["programAdmin", "submissionForm", true],
    ["newsWriter", "submissionForm", false],
    ["newsWriter", "partners", true],
    ["reviewer", "partners", false],
    ["digitalMarketing", "partners", false],
    ["reviewer", "documents", false],
    ["digitalMarketing", "pricing", false],
    ["reviewer", "pricing", false],
    ["reviewer", "content", false],
    ["reviewer", "media", false],
    ["reviewer", "paymentHelp", false],
    ["reviewer", "reminders", false],
    ["programAdmin", "programConfig", true],
    ["programAdmin", "content", true],
    ["programAdmin", "pricing", true],
    ["programAdmin", "partners", true],
    ["programAdmin", "programPaymentConfig", true],
    ["programAdmin", "fundingDecision", true],
    ["programAdmin", "ambassadors", true],
    ["programAdmin", "reminders", true],
    ["programAdmin", "paymentHelp", true],
    // Payments export is read-level (reporting.controller.ts); news writers have no payments permission.
    ["digitalMarketing", "paymentsExport", true],
    ["programAdmin", "paymentsExport", true],
    ["reviewer", "paymentsExport", false],
    ["newsWriter", "paymentsExport", false],
    // Score save, document review, category switch: review:write or applications:write.
    ["reviewer", "review", true],
    ["programAdmin", "review", true],
    ["digitalMarketing", "review", false],
    ["newsWriter", "review", false],
  ] as const)("%s may %s: %s", (role, action, expected) => {
    expect(can(role, action)).toBe(expected);
  });

  it("grant-all permissions pass every write", () => {
    for (const anyOf of Object.values(programWritePermissions)) {
      expect(hasRequiredPermissions(new Set(["platform.manage"]), anyOf)).toBe(true);
    }
  });
});

describe("menu rules against prod roles", () => {
  const sees = (role: string, menuId: string) =>
    hasRequiredPermissions(new Set(ROLES[role]), getRequiredPermissionsForMenuItem(menuId));

  it.each([
    // Revenue shows gross/fee/net: payments:read or payments:write, not program:write alone.
    ["digitalMarketing", "revenue", true],
    ["reviewer", "revenue", false],
    ["newsWriter", "revenue", false],
    // Reminders: the API needs participants:write or program:write, so announcements/payments writers do not see it.
    ["digitalMarketing", "reminders", true],
    ["programAdmin", "reminders", true],
    ["newsWriter", "reminders", false],
    ["reviewer", "reminders", false],
    // ambassadors:recap opens the recap and nothing that shows ambassador emails or participants.
    ["affiliateRecap", "ambassadors-recap", true],
    ["affiliateRecap", "ambassadors", false],
    ["affiliateRecap", "participants", false],
    ["affiliateRecap", "analytics", false],
    ["digitalMarketing", "ambassadors-recap", true],
    ["programAdmin", "ambassadors-recap", true],
    ["reviewer", "ambassadors-recap", false],
    // contacts:manage is its own key: program:write (or any broad program role) does not open the YBB-wide contact list.
    ["partnerContacts", "partner-contacts", true],
    ["partnerContacts", "participants", false],
    ["programWriter", "partner-contacts", false],
    ["programAdmin", "partner-contacts", false],
    ["digitalMarketing", "partner-contacts", false],
  ] as const)("%s sees %s: %s", (role, menuId, expected) => {
    expect(sees(role, menuId)).toBe(expected);
  });

  it("an announcements-only or payments-write-only admin no longer sees reminders", () => {
    for (const permission of ["announcements:write", "payments:write"]) {
      expect(hasRequiredPermissions(new Set([permission]), getRequiredPermissionsForMenuItem("reminders"))).toBe(false);
    }
  });
});


describe("buildPermissionSet scopes program grants like the API", () => {
  const grant = (programId: string, programSlug: string, permissions: string[]) => ({ programId, programSlug, permissions });
  // Reviewer role, with participants:read granted on the 2026 edition only.
  const profile = {
    permissions: ROLES.reviewer,
    customPermissions: ["Support:Read"],
    assignedPrograms: [grant("p-2026", "cys-2026", ["participants:read"]), grant("p-2027", "cys-2027", ["review:write"])],
    accessiblePrograms: [grant("p-2026", "cys-2026", ["participants:read"]), grant("p-2027", "cys-2027", ["review:write"])],
  } as unknown as AdminProfile;
  const seesAmbassadors = (programId?: string) =>
    hasRequiredPermissions(buildPermissionSet(profile, programId), getRequiredPermissionsForMenuItem("ambassadors"));

  it("counts a grant only on the program it was given for", () => {
    expect(seesAmbassadors("p-2026")).toBe(true);
    expect(seesAmbassadors("p-2027")).toBe(false);
  });

  it("matches the program by route slug as well as by id", () => {
    expect(seesAmbassadors("cys-2026")).toBe(true);
    expect(seesAmbassadors("cys-2027")).toBe(false);
  });

  it("keeps role and custom permissions on every program, lowercased", () => {
    const set = buildPermissionSet(profile, "p-2027");
    expect(set.has("review:read")).toBe(true);
    expect(set.has("support:read")).toBe(true);
    expect(set.has("review:write")).toBe(true);
  });

  it("counts every grant when no program is in context, and nothing for a missing profile", () => {
    expect(seesAmbassadors()).toBe(true);
    expect(buildPermissionSet(null, "p-2026").size).toBe(0);
  });

  it("gives an unassigned program only the role and custom permissions", () => {
    expect(seesAmbassadors("p-other")).toBe(false);
  });
});

describe("programReadPermissions gate the landing-page widgets like the API", () => {
  const roles: Record<string, string[]> = {
    ...ROLES,
    finance: ["program:read", "participants:read", "payments:read", "payments:write"],
    customerService: ["program:read", "applications:read", "participants:read", "support:read", "support:write", "payments:read", "support:impersonate"],
    editor: ["program:read", "content:read", "content:write", "documents:read", "documents:write", "media:read", "media:write", "announcements:read", "announcements:write"],
  };
  const reads = (role: string, set: keyof typeof programReadPermissions) =>
    hasRequiredPermissions(new Set(roles[role]), programReadPermissions[set]);

  it.each([
    // Neither the News Writer nor the recap-only admin may read applicants or invoices.
    ["newsWriter", "applications", false],
    ["newsWriter", "invoices", false],
    ["affiliateRecap", "applications", false],
    ["affiliateRecap", "invoices", false],
    ["editor", "applications", false],
    ["editor", "invoices", false],
    // Roles that use these pages today keep them.
    ["reviewer", "applications", true],
    ["reviewer", "invoices", false],
    ["digitalMarketing", "applications", true],
    ["digitalMarketing", "invoices", true],
    ["programAdmin", "applications", true],
    ["programAdmin", "invoices", true],
    ["finance", "applications", true],
    ["finance", "invoices", true],
    ["customerService", "applications", true],
    ["customerService", "invoices", true],
  ] as const)("%s reads %s: %s", (role, set, expected) => {
    expect(reads(role, set)).toBe(expected);
  });

  it("every admin who sees a page that lists applicants or invoices can read them", () => {
    const applicantMenus = ["submissions", "scoring", "scoring-fully-funded", "scoring-interview", "participants"];
    for (const menu of applicantMenus) {
      for (const permission of getRequiredPermissionsForMenuItem(menu)) {
        expect(programReadPermissions.applications).toContain(permission);
      }
    }
    for (const permission of getRequiredPermissionsForMenuItem("payments")) {
      expect(programReadPermissions.invoices).toContain(permission);
    }
  });

  it("the platform tier is not narrowed here: grant-all permissions pass", () => {
    expect(hasRequiredPermissions(new Set(["*"]), programReadPermissions.applications)).toBe(true);
    expect(hasRequiredPermissions(new Set(["*"]), programReadPermissions.invoices)).toBe(true);
  });
});
