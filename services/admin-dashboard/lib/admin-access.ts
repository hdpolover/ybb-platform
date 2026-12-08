import type { AdminProfile } from "@/app/contexts/AuthContext";
import type { NavItem, NavSection } from "@/lib/nav-config";

export type PermissionDefinition = {
  key: string;
  label: string;
  description: string;
};

export type PermissionCategoryDefinition = {
  id: string;
  name: string;
  permissions: PermissionDefinition[];
};

export const permissionCategories: PermissionCategoryDefinition[] = [
  {
    id: "platform",
    name: "Platform Access",
    permissions: [
      { key: "platform_access", label: "Platform access", description: "Access the platform-wide admin experience." },
      { key: "platform.manage", label: "Manage platform", description: "Manage platform-wide settings and data." },
      { key: "brand.manage", label: "Manage brand", description: "Manage brand-scoped configuration and content." },
      { key: "program:read", label: "View program", description: "Open program workspaces and dashboards." },
      { key: "program:write", label: "Manage program", description: "Edit program configuration and master data." },
    ],
  },
  {
    id: "admins",
    name: "Administrator Access",
    permissions: [
      { key: "admin.manage", label: "Manage admins", description: "Create, edit, reset, and deactivate administrators." },
      { key: "roles.manage", label: "Manage roles", description: "Create and edit admin roles and permission sets." },
    ],
  },
  {
    id: "applications",
    name: "Applications",
    permissions: [
      { key: "applications:read", label: "View submissions", description: "Read submissions, essays, and application records." },
      { key: "applications:write", label: "Manage submissions", description: "Review and update application-related records." },
      { key: "review:read", label: "View scoring", description: "Open scoring and interview review flows." },
      { key: "review:write", label: "Score applicants", description: "Submit or update reviews and scores." },
    ],
  },
  {
    id: "participants",
    name: "Participants",
    permissions: [
      { key: "participants:read", label: "View participants", description: "Access participant and ambassador records." },
      { key: "participants:write", label: "Manage participants", description: "Update participant and ambassador records." },
      { key: "ambassadors:recap", label: "View affiliate recap", description: "Open the monthly affiliate recap: referral counts per ambassador. Opens no ambassador or participant screens." },
      { key: "support:read", label: "View support", description: "Read support tickets and participant issues." },
      { key: "support:write", label: "Manage support", description: "Respond to and manage support tickets." },
      { key: "support:impersonate", label: "View as participant", description: "Open a read-only view of a participant's portal for support." },
    ],
  },
  {
    id: "content",
    name: "Content",
    permissions: [
      { key: "content:read", label: "View content", description: "Open content-management screens for a program." },
      { key: "content:write", label: "Manage content", description: "Create and edit program content." },
      { key: "announcements:read", label: "View announcements", description: "Open the announcements module." },
      { key: "announcements:write", label: "Manage announcements", description: "Create and publish announcements." },
      { key: "media:read", label: "View media library", description: "Access uploaded media assets." },
      { key: "media:write", label: "Manage media library", description: "Upload and delete media assets." },
      { key: "documents:read", label: "View documents", description: "Access documents, templates, and guidelines." },
      { key: "documents:write", label: "Manage documents", description: "Edit document templates and uploaded files." },
      { key: "partnerships:read", label: "View partnerships", description: "Access partnership records and content." },
      { key: "partnerships:write", label: "Manage partnerships", description: "Manage partnership records." },
      { key: "contacts:manage", label: "Manage partner contacts", description: "Add, edit and unsubscribe YBB-wide partner and campus email contacts" },
    ],
  },
  {
    id: "payments",
    name: "Payments",
    permissions: [
      { key: "payments:read", label: "View payments", description: "Access payment records and payment master data." },
      { key: "payments:write", label: "Manage payments", description: "Update payment-related configuration and records." },
    ],
  },
];

/**
 * Permissions that only a role may grant: platform tier, admin and role management.
 * Hand-mirrored from services/api/src/shared/admin-extra-permissions.ts
 * (PRIVILEGED_PERMISSIONS); keep the two in step. The API is the authority and
 * rejects these in per-admin extras with a 400.
 */
export const PRIVILEGED_PERMISSIONS: readonly string[] = [
  "*",
  "platform_access",
  "platform.manage",
  "brand.manage",
  "admin.manage",
  "roles.manage",
];

export function isPrivilegedPermission(permission: string): boolean {
  const value = permission.trim().toLowerCase();
  return value.endsWith("*") || PRIVILEGED_PERMISSIONS.includes(value);
}

/** The catalog minus privileged keys: what the per-admin "Extra permissions" section offers. */
export const extraPermissionCategories: PermissionCategoryDefinition[] = permissionCategories
  .map((category) => ({
    ...category,
    permissions: category.permissions.filter((permission) => !isPrivilegedPermission(permission.key)),
  }))
  .filter((category) => category.permissions.length > 0);

const menuPermissionRules: Record<string, string[]> = {
  dashboard: [],
  analytics: ["participants:read", "payments:read", "program:read"],
  payments: ["payments:read", "payments:write", "program:write"],
  // Gross/fee/net revenue; the API requires the same.
  revenue: ["payments:read", "payments:write"],
  scoring: ["review:read", "review:write", "applications:read", "applications:write"],
  "scoring-fully-funded": ["review:read", "review:write", "applications:read", "applications:write"],
  "scoring-interview": ["review:read", "review:write", "applications:read", "applications:write"],
  // The rubric is program configuration, not a review action: reviewers
  // (review:write) score against it but must not be able to change it.
  "scoring-rubric": ["program:write"],
  participants: ["participants:read", "participants:write", "applications:read", "program:write"],
  ambassadors: ["participants:read", "participants:write", "program:write"],
  // AMBASSADOR_RECAP_PERMISSIONS in services/api ambassador-access.util.ts.
  "ambassadors-recap": ["ambassadors:recap", "participants:read", "participants:write", "program:write"],
  // services/api partner-contacts controller: contacts:manage only, no program:write fallback.
  "partner-contacts": ["contacts:manage"],
  "support-tickets": ["support:read", "support:write", "admin.manage"],
  "media-library": ["media:read", "media:write", "content:read", "content:write", "program:write"],
  submissions: ["applications:read", "applications:write", "review:read", "review:write", "program:write"],
  "submissions-agreement-letters": ["applications:read", "applications:write", "program:write"],
  documents: ["documents:read", "documents:write", "content:read", "content:write", "program:write"],
  "documents-program-documents": ["documents:read", "documents:write", "content:read", "content:write", "program:write"],
  "documents-loa-template": ["documents:write", "content:write", "program:write"],
  "documents-program-guidelines": ["documents:read", "documents:write", "content:read", "content:write", "program:write"],
  announcements: ["announcements:read", "announcements:write", "content:read", "content:write", "program:write"],
  // Reminders mail real participants about money owed; the API's write
  // requirement (participant-reminders controller) is participants:write or program:write.
  reminders: ["participants:write", "program:write"],
  partnerships: ["partnerships:read", "partnerships:write", "content:read", "content:write", "program:write"],
  "master-data": ["program:write", "payments:write", "content:write"],
  "program-details": ["program:write"],
  "submission-form": ["program:write", "applications:write"],
  "program-payments": ["payments:read", "payments:write", "program:write"],
  "payment-methods": ["payments:read", "payments:write", "program:write"],
  timelines: ["program:write"],
  "program-testimonies": ["content:write", "program:write"],
  "video-testimonies": ["content:write", "program:write"],
  "program-photos": ["media:write", "content:write", "program:write"],
  "program-rundowns": ["program:write"],
  "program-speakers": ["content:write", "program:write"],
  "program-awards": ["content:write", "program:write"],
  faqs: ["content:write", "program:write"],
  settings: ["program:write"],
  "main-configuration": ["program:write"],
};

// Write permissions the API enforces inside a program the admin can reach
// (services/api: program-announcements, payment-admin and applications
// controllers). Keep the two in step, or a control here offers an action the
// API answers with 403.
export const programWritePermissions = {
  announcements: ["announcements:write", "content:write", "program:write"],
  payments: ["payments:write"],
  // Receipt resend and payment-help mail are support replies; program:write runs the programme.
  resendReceipt: ["payments:write", "support:write", "program:write"],
  // notify-payment-issue: support staff send payment help without payments:write.
  paymentHelp: ["payments:write", "support:write", "program:write"],
  // Support ticket reply, status change and delete (admin-support-tickets.controller.ts).
  support: ["support:write"],
  // Read-only "view as participant" (SupportAccessService.createReadOnlyImpersonation).
  supportView: ["support:impersonate"],
  // Per-program payment method overlay (payment-admin controller).
  programPaymentConfig: ["payments:write", "program:write"],
  fundingDecision: ["review:write", "applications:write"],
  // Score save, review actions, document review, category switch (REVIEW_WRITE_PERMISSIONS in applications.controller.ts).
  review: ["review:write", "applications:write"],
  // Payments export is read-level, mirrors reporting.controller.ts PAYMENT_EXPORT_PERMISSIONS.
  paymentsExport: ["payments:read", "payments:write"],
  reminders: ["participants:write", "program:write"],
  applicationEdit: ["applications:write"],
  applicationSubmit: ["applications:write", "payments:write"],
  // program-content-access.util.ts CONTENT_WRITE_PERMISSIONS, admin-media and
  // ambassador-access.util.ts.
  programConfig: ["program:write"],
  content: ["content:write", "program:write"],
  gallery: ["media:write", "content:write", "program:write"],
  partners: ["partnerships:write", "content:write", "program:write"],
  // LOA templates, batches, signatures and resources are official documents, not content.
  documents: ["documents:write", "program:write"],
  pricing: ["payments:write", "program:write"],
  // Form fields, essays, categories and subthemes are program configuration.
  submissionForm: ["program:write"],
  media: ["media:write", "content:write", "program:write"],
  ambassadors: ["participants:write", "program:write"],
} as const satisfies Record<string, readonly string[]>;

// Read permissions the API enforces on the data behind each widget. Keep the
// two in step: a widget fetched without one of these gets a 403 from the API
// (services/api: applications.controller.ts APPLICATION_READ_PERMISSIONS,
// payment-admin.controller.ts INVOICE_READ_PERMISSIONS). The sets are the menu
// rules above, so anyone who can open the page can read what it lists. The
// per-criterion review read (REVIEW_READ_PERMISSIONS) is narrower: only the
// scoring menu rules, so participants:* and program:write alone are refused.
export const programReadPermissions = {
  // Applicant names and emails: the submissions, scoring and participants menus.
  applications: [
    "applications:read",
    "applications:write",
    "review:read",
    "review:write",
    "participants:read",
    "participants:write",
    "program:write",
  ],
  // Invoice list, detail and proof: the payments menu.
  invoices: ["payments:read", "payments:write", "program:write"],
} as const satisfies Record<string, readonly string[]>;

export function getRequiredPermissionsForMenuItem(itemId: string): string[] {
  return menuPermissionRules[itemId] ?? [];
}

/**
 * The permissions the admin holds, for the menu and control gates.
 *
 * With a programId (UUID or the route's slug) this is what the API's
 * assertProgramPermission counts for that program: role and custom permissions,
 * plus the grants on THAT program only. A grant on another edition does not
 * count, or the dashboard would offer a screen the API answers with 403.
 * Without one (platform-level pages) every grant counts.
 */
export function buildPermissionSet(profile: AdminProfile | null, programId?: string): Set<string> {
  if (!profile) {
    return new Set<string>();
  }

  const isRequestedProgram = (program: { programId: string; programSlug?: string | null }) =>
    program.programId === programId || program.programSlug === programId;

  const programGrants = programId
    ? [...profile.assignedPrograms, ...profile.accessiblePrograms].filter(isRequestedProgram)
    : profile.assignedPrograms;

  return new Set(
    [
      ...profile.permissions,
      ...profile.customPermissions,
      // Brand rows grant nothing (owner policy 2026-11-19); the API ignores them too.
      ...programGrants.flatMap((program) => program.permissions),
    ].map((permission) => permission.toLowerCase()),
  );
}

export function hasRequiredPermissions(
  permissionSet: Set<string>,
  requiredPermissions: readonly string[],
): boolean {
  if (requiredPermissions.length === 0) {
    return true;
  }

  if (
    permissionSet.has("*") ||
    permissionSet.has("platform.*") ||
    permissionSet.has("admin.*") ||
    permissionSet.has("platform.manage")
  ) {
    return true;
  }

  return requiredPermissions.some((permission) => permissionSet.has(permission.toLowerCase()));
}

export function filterProgramNavSectionsByPermissions(
  sections: NavSection[],
  permissionSet: Set<string>,
): NavSection[] {
  const filteredSections = sections
    .map((section) => {
      const items = section.items
        .map((item) => filterNavItemByPermissions(item, permissionSet))
        .filter((item): item is NavItem => Boolean(item));

      return {
        ...section,
        items,
      };
    })
    .filter((section) => section.items.length > 0);

  return filteredSections;
}

function filterNavItemByPermissions(item: NavItem, permissionSet: Set<string>): NavItem | null {
  const filteredChildren = item.children
    ?.map((child) => filterNavItemByPermissions(child, permissionSet))
    .filter((child): child is NavItem => Boolean(child));

  const canAccessSelf = hasRequiredPermissions(permissionSet, getRequiredPermissionsForMenuItem(item.id));
  const hasVisibleChildren = (filteredChildren?.length ?? 0) > 0;

  if (!canAccessSelf && !hasVisibleChildren) {
    return null;
  }

  return {
    ...item,
    ...(filteredChildren ? { children: filteredChildren } : {}),
  };
}

export type FlattenedMenuItem = {
  id: string;
  label: string;
  href: string;
  requiredPermissions: string[];
  depth: number;
};

export function flattenProgramNavSections(sections: NavSection[]): FlattenedMenuItem[] {
  return sections.flatMap((section) =>
    section.items.flatMap((item) => flattenNavItem(item, 0)),
  );
}

function flattenNavItem(item: NavItem, depth: number): FlattenedMenuItem[] {
  const current: FlattenedMenuItem = {
    id: item.id,
    label: item.label,
    href: item.href,
    requiredPermissions: getRequiredPermissionsForMenuItem(item.id),
    depth,
  };

  return [current, ...(item.children?.flatMap((child) => flattenNavItem(child, depth + 1)) ?? [])];
}
