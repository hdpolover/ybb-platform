/**
 * Shared API client for the admin dashboard.
 *
 * Single source of truth for all API calls. Builds on the same
 * patterns as `app/platform/api.ts` (JWT Bearer, env base URL,
 * unwrap `data` envelope automatically).
 */

import { validateUploadFile } from "@/lib/upload-validation";
import {
  buildActivityQuery,
  buildSecurityEventsQuery,
  type AuditActivityFilters,
  type SecurityEventFilters,
} from "@/lib/audit-log";
import { redirectToLogin } from "@/src/shared/login-redirect";
import {
  requestAdminProfileRefresh,
  shouldRefreshAdminProfileForMutation,
} from "@/src/shared/admin-profile-refresh";
import type { ReadinessSummaryRow } from "@/lib/readiness-summary";
import type { DeletionInsights } from "@/lib/deletion-insights";

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function buildApiUrl(path: string): string {
  const baseUrl = process.env.NEXT_PUBLIC_API_URL;
  if (!baseUrl) throw new Error("NEXT_PUBLIC_API_URL is not configured.");
  return `${baseUrl}${path}`;
}

export function getAccessToken(): string {
  if (typeof window === "undefined")
    throw new Error("Authentication is only available in the browser.");
  const token = window.localStorage.getItem("access_token");
  if (!token) {
    redirectToLogin("session_expired");
    throw new Error("Session expired. Redirecting to login...");
  }
  return token;
}

/** A single field-level validation failure, as emitted by the global HttpExceptionFilter's `errors` array. */
export type ApiFieldError = { path: string; message: string };

/**
 * One unmet publish-readiness rule, as emitted by the `POST /programs/:id/publish`
 * 422 body: `{ message, blockers: [...] }`. `status` is "fail" for a rule that
 * actively fails, "overridden" for one a platform admin has waived, and
 * "unknown" for one that couldn't be evaluated (also the safe fallback when
 * the server sends a status we don't recognise — see parsePublishBlockers).
 */
export type PublishBlocker = {
  ruleId: string;
  title: string;
  symptom: string;
  status: "pass" | "fail" | "overridden" | "unknown";
  fix: { label: string; href: string };
};

const KNOWN_BLOCKER_STATUSES: ReadonlySet<PublishBlocker["status"]> = new Set([
  "pass",
  "fail",
  "overridden",
  "unknown",
]);

function parsePublishBlockers(raw: unknown): PublishBlocker[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed = raw
    .filter((b): b is Record<string, unknown> => typeof b === "object" && b !== null)
    .filter((candidate) => {
      return (
        typeof candidate.ruleId === "string" &&
        typeof candidate.title === "string" &&
        typeof candidate.symptom === "string" &&
        typeof candidate.fix === "object" &&
        candidate.fix !== null &&
        typeof (candidate.fix as { label?: unknown }).label === "string" &&
        typeof (candidate.fix as { href?: unknown }).href === "string"
      );
    })
    .map((candidate): PublishBlocker => {
      const status = candidate.status;
      // A missing/unrecognised status is coerced to "unknown" rather than
      // "fail": "unknown" is the honest description of a status we couldn't
      // interpret, and it's the one value that never offers an override
      // affordance that could never work.
      const safeStatus: PublishBlocker["status"] =
        typeof status === "string" && KNOWN_BLOCKER_STATUSES.has(status as PublishBlocker["status"])
          ? (status as PublishBlocker["status"])
          : "unknown";
      return {
        ruleId: candidate.ruleId as string,
        title: candidate.title as string,
        symptom: candidate.symptom as string,
        status: safeStatus,
        fix: candidate.fix as { label: string; href: string },
      };
    });
  return parsed.length > 0 ? parsed : undefined;
}

/**
 * Error carrying the API's machine-readable `errorCode` alongside its message,
 * so callers can branch on the code instead of pattern-matching English copy.
 * Also carries `fieldErrors` when the server responded with a structured
 * `{ message, errors: [{ path, message }] }` body (field-level validation
 * failures), so callers can key a form error onto the exact field instead of
 * only having a flattened message string. `status` lets callers distinguish
 * e.g. 409 (conflict, no active rubric / gate closed) from 400 (validation).
 * `blockers` is populated for the 422 the publish-readiness gate returns, so
 * callers can render the unmet rules without a second request.
 * Extends Error, so existing `err instanceof Error` handling still works.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly errorCode?: string;
  readonly fieldErrors?: ApiFieldError[];
  readonly blockers?: PublishBlocker[];
  /** Current audience size on an AUDIENCE_CHANGED 409. */
  readonly count?: number;

  constructor(
    message: string,
    status: number,
    errorCode?: string,
    fieldErrors?: ApiFieldError[],
    blockers?: PublishBlocker[],
    count?: number,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.errorCode = errorCode;
    this.fieldErrors = fieldErrors;
    this.blockers = blockers;
    this.count = count;
  }
}

function parseFieldErrors(raw: unknown): ApiFieldError[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed = raw.filter(
    (e): e is ApiFieldError =>
      typeof e === "object" &&
      e !== null &&
      typeof (e as { path?: unknown }).path === "string" &&
      typeof (e as { message?: unknown }).message === "string",
  );
  return parsed.length > 0 ? parsed : undefined;
}

async function readErrorBody(
  res: Response,
): Promise<{
  message: string;
  errorCode?: string;
  fieldErrors?: ApiFieldError[];
  blockers?: PublishBlocker[];
  count?: number;
}> {
  try {
    const body = (await res.json()) as {
      count?: unknown;
      message?: string | string[];
      error?: string;
      errorCode?: string;
      errors?: unknown;
      blockers?: unknown;
    };
    const errorCode = typeof body.errorCode === "string" ? body.errorCode : undefined;
    const fieldErrors = parseFieldErrors(body.errors);
    const blockers = parsePublishBlockers(body.blockers);
    const count = typeof body.count === "number" ? body.count : undefined;
    if (Array.isArray(body.message)) return { message: body.message.join(", "), errorCode, fieldErrors, blockers, count };
    if (typeof body.message === "string") return { message: body.message, errorCode, fieldErrors, blockers, count };
    if (typeof body.error === "string") return { message: body.error, errorCode, fieldErrors, blockers, count };
  } catch { /* fall through */ }
  return { message: "Something went wrong. Please try again." };
}

async function readErrorMessage(res: Response): Promise<string> {
  return (await readErrorBody(res)).message;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${getAccessToken()}`);

  if (
    !(init?.body instanceof FormData) &&
    init?.method &&
    init.method !== "GET" &&
    !headers.has("Content-Type")
  ) {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(buildApiUrl(path), { ...init, headers });

  if (res.status === 401) {
    redirectToLogin("session_expired");
    throw new Error("Session expired. Redirecting to login...");
  }

  if (!res.ok) {
    const { message, errorCode, fieldErrors, blockers, count } = await readErrorBody(res);
    throw new ApiError(message, res.status, errorCode, fieldErrors, blockers, count);
  }
  if (res.status === 204) {
    if (shouldRefreshAdminProfileForMutation(path, method)) {
      requestAdminProfileRefresh();
    }
    return undefined as T;
  }

  const payload = await res.json();
  // Unwrap `{ data: ... }` envelope if present
  const result =
    payload && typeof payload === "object" && "data" in payload
      ? (payload.data as T)
      : (payload as T);

  if (shouldRefreshAdminProfileForMutation(path, method)) {
    requestAdminProfileRefresh();
  }

  return result;
}

async function requestText(path: string, init?: RequestInit): Promise<string> {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${getAccessToken()}`);

  const res = await fetch(buildApiUrl(path), { ...init, headers });

  if (res.status === 401) {
    redirectToLogin("session_expired");
    throw new Error("Session expired. Redirecting to login...");
  }

  if (!res.ok) throw new Error(await readErrorMessage(res));
  return res.text();
}

async function requestBlob(path: string, init?: RequestInit): Promise<Blob> {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${getAccessToken()}`);
  if (
    !(init?.body instanceof FormData) &&
    init?.method &&
    init.method !== "GET" &&
    !headers.has("Content-Type")
  ) {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(buildApiUrl(path), { ...init, headers });

  if (res.status === 401) {
    redirectToLogin("session_expired");
    throw new Error("Session expired. Redirecting to login...");
  }

  if (!res.ok) throw new Error(await readErrorMessage(res));
  return res.blob();
}

// ─── Pagination helper ────────────────────────────────────────────────────────

export type PaginatedMeta = {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
};

export type Paginated<T> = {
  data: T[];
  meta: PaginatedMeta;
};

// The API's TransformInterceptor wraps paginated responses as:
// { statusCode, message, data: T[], meta: { meta: PaginatedMeta } | PaginatedMeta }
// request() only returns payload.data (the array), discarding meta.
// Use requestPaginated() for any endpoint that returns { data: [], meta: {} }.
async function requestPaginated<T>(path: string, init?: RequestInit): Promise<Paginated<T>> {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${getAccessToken()}`);
  if (
    !(init?.body instanceof FormData) &&
    init?.method &&
    init.method !== "GET" &&
    !headers.has("Content-Type")
  ) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(buildApiUrl(path), { ...init, headers });
  if (res.status === 401) {
    redirectToLogin("session_expired");
    throw new Error("Session expired. Redirecting to login...");
  }
  if (!res.ok) throw new Error(await readErrorMessage(res));
  const payload = await res.json() as {
    data?: T[];
    meta?: Record<string, unknown> & { meta?: PaginatedMeta };
  };
  const data: T[] = (payload.data ?? []) as T[];
  const rawMeta = (payload.meta ?? {}) as Record<string, unknown> & { meta?: PaginatedMeta };
  const meta = (rawMeta.meta ?? rawMeta) as PaginatedMeta;
  return { data, meta };
}

// ─── Types ────────────────────────────────────────────────────────────────────

export type AdminRole = {
  id: string;
  name: string;
  description?: string | null;
  permissions: string[];
  isActive: boolean;
  usersCount?: number;
  createdAt?: string;
  updatedAt?: string;
};

export type Admin = {
  id: string;
  userId: string;
  fullName: string;
  roleId: string | null;
  role: AdminRole | null;
  user: {
    id: string;
    email: string;
    isActive: boolean;
    createdAt: string;
  };
  brandIds: string[];
  programIds?: string[];
  brands?: Array<{
    brandId: string;
    brandName: string;
    roleInBrand?: string | null;
    permissions: string[];
  }>;
  programs?: Array<{
    programId: string;
    programName: string;
    brandId: string;
    roleInProgram?: string | null;
    permissions: string[];
  }>;
  lastLoginAt?: string | null;
  avatarUrl?: string | null;
  accessiblePrograms?: Array<{
    programId: string;
    brandId: string;
    brandName: string;
    brandSlug: string;
    programName: string;
    programSlug: string;
    programYear: number;
    programStatus: string;
    isActive: boolean;
    startDate: string;
    endDate: string;
    logoUrl?: string | null;
    role: string | null;
    permissions: string[];
    accessType: "assigned" | "platform";
  }>;
  accessLevel: number | null;
  canManageAdmins: boolean;
  canAssignRoles: boolean;
  customPermissions?: string[];
  createdAt: string;
  updatedAt: string;
};

export type UpdateAdminInput = {
  fullName?: string;
  roleId?: string;
  brandIds?: string[];
  programIds?: string[];
  isActive?: boolean;
  // Non-privileged extras on top of the role; omit to leave the stored value alone.
  customPermissions?: string[];
};

export type CreateAdminRoleInput = {
  name: string;
  description?: string;
  permissions: string[];
};

export type UpdateAdminRoleInput = Partial<CreateAdminRoleInput>;

export type User = {
  id: string;
  email: string;
  brandId: string | null;
  isActive: boolean;
  emailVerified: boolean;
  role?: string;
  isOnboardingCompleted: boolean;
  createdAt: string;
  updatedAt: string;
};

export type AdminAnalytics = {
  programs: {
    total: number;
    published: number;
    active: number;
    draft: number;
  };
  users: {
    total: number;
    active: number;
    new_this_month: number;
  };
  applications: {
    total: number;
    by_status: Record<string, number>;
  };
  participants: {
    total: number;
  };
  top_programs: Array<{ id: string; name: string; applicants: number }>;
};

export type ProgramDashboardAnalytics = {
  kpis: {
    registeredUsers: number;
    registrationsToday: number;
    formsStarted: number;
    submittedApplications: number;
    registeredOnly: number;
    totalAmbassadors: number;
    activeAmbassadors: number;
    referredParticipants: number;
    referredParticipantsPercent: number;
    programStatus: string;
    programStatusDate: string | null;
  };
  trend: {
    daily: Array<{ label: string; registrations: number }>;
    weekly: Array<{ label: string; registrations: number }>;
    monthly: Array<{ label: string; registrations: number }>;
  };
  gender: Array<{ name: string; value: number }>;
  age: Array<{ range: string; count: number }>;
  nationalities: Array<{ country: string; count: number }>;
  topAmbassadors: Array<{ name: string; country: string; referrals: number }>;
};

export type PlatformMetricsSnapshot = {
  raw: string;
};

export type ProgramFaq = {
  id: string;
  programId: string;
  question: string;
  answer: string;
  category: string | null;
  order: number;
  isActive: boolean;
};

export type ProgramSpeaker = {
  id: string;
  programId: string;
  name: string;
  title: string | null;
  organization: string | null;
  bio: string | null;
  photoUrl: string | null;
  email: string | null;
  linkedinUrl: string | null;
  order: number;
};

export type ProgramTestimonial = {
  id: string;
  programId: string | null;
  brandId: string | null;
  name: string;
  role: string | null;
  company: string | null;
  testimonial: string;
  category: string | null;
  type: string;
  videoUrl: string | null;
  thumbnailUrl: string | null;
  avatarUrl: string | null;
  rating: number | null;
  alumniYear?: number | null;
  isFeatured: boolean | null;
  isActive: boolean;
  order: number;
};

export type ProgramTimeline = {
  id: string;
  programId: string;
  title: string;
  description: string | null;
  date: string;
  endDate: string | null;
  order: number;
  type: string;
  isActive: boolean;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function pickTimelineDate(source: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function normalizeProgramTimeline(raw: unknown): ProgramTimeline {
  const source = asRecord(raw);
  return {
    id: asString(source.id),
    programId: asString(source.programId ?? source.program_id),
    title: asString(source.title),
    description:
      typeof source.description === "string" ? source.description : null,
    date: pickTimelineDate(source, ["date", "startDate", "start_date"]),
    endDate: pickTimelineDate(source, ["endDate", "end_date"]) || null,
    order: asNumber(source.order),
    type: asString(source.type, "custom"),
    isActive: asBoolean(source.isActive ?? source.is_active, true),
  };
}

export type ProgramSchedule = {
  id: string;
  programId: string;
  day: string;
  activity: string;
  description: string | null;
  startTime: string | null;
  endTime: string | null;
  location: string | null;
  speaker: string | null;
  order: number;
  isActive: boolean;
};

export type ProgramGalleryItem = {
  id: string;
  programId: string;
  imageUrl: string;
  title: string | null;
  description: string | null;
  year: number | null;
  order: number;
  isActive: boolean;
};

// Mirrors the Go PaymentMethodEntity on the payment service (snake_case keys
// over the wire). Keep field names in sync with
// services/payment/internal/domain/entities/payment_method.go.
export type PaymentMethodType = "AUTOMATIC" | "MANUAL";

export type PaymentMethodFeeConfig = {
  fixed_fee: number;
  percentage_fee: number;
  min_fee: number;
  currency: string;
  is_surcharge: boolean;
};

export type PaymentMethod = {
  id: string;
  name: string;
  code: string;
  type: PaymentMethodType;
  is_active: boolean;
  display_name: string;
  description: string;
  icon: string;
  gateway_name: string;
  gateway_type: string;
  bank_name: string;
  account_number: string;
  account_name: string;
  instructions: string;
  requires_proof: boolean;
  admin_instructions: string;
  sort_order: number;
  config?: PaymentMethodFeeConfig;
};

/**
 * A single editable field in the admin Edit-Submission drawer.
 * Mirrors SubmissionFormFieldAdminDto from the API.
 */
export type SubmissionFormFieldAdmin = {
  /** Field machine name (key in personalData or essayAnswers). */
  name: string;
  /** Human-readable label. */
  label: string;
  /** Raw field type: 'text' | 'textarea' | 'select' | 'date' | 'file' | … */
  type: string;
  /** Which JSON blob this value should be written to on save. */
  store: "personalData" | "essayAnswers";
  /** Section the field belongs to. */
  section: string;
  isRequired: boolean;
  /** Current persisted value (always a string; objects/arrays are JSON-serialised). */
  value: string;
  /** True for file/upload fields — display only, no edit control. */
  readonly: boolean;
  options?: Array<{ label: string; value: string }>;
  /** validationRules.inputType from the field definition (e.g. 'country_select'), when set. */
  inputType?: string;
  order: number;
};

export type SubmissionSectionAdmin = {
  section: string;
  label: string;
  fields: SubmissionFormFieldAdmin[];
};

export type FundingDecision = "awarded" | "not_awarded";

export type Application = {
  id: string;
  programId: string;
  participantId: string;
  status: string;
  applicationCategory: string;
  ticketStatus?: string | null;
  scoreTotal: number | null;
  scoreStatus: string | null;
  /**
   * List-endpoint-only essay-completeness summary (see ApplicationResponseDto.essayFilled
   * on the API). Undefined on responses that don't populate it (e.g. the
   * single-application detail endpoint).
   */
  essayFilled?: "filled" | "partial" | "empty";
  registrationPaymentStatus: string;
  programPaymentStatus: string;
  /** Fully Funded selection result; null until an admin records one. Only meaningful for fully_funded applications. */
  fundingDecision?: FundingDecision | null;
  motivationLetter?: string;
  achievements?: string;
  experiences?: string;
  twibbonLink?: string;
  referralCode?: string | null;
  sourceAccountName?: string | null;
  requirementLink?: string | null;
  subthemeId?: string | null;
  subthemeName?: string | null;
  essays?: Array<{
    id: string;
    question: string;
    answer: string | null;
    wordLimit: number | null;
    order: number;
    isRequired: boolean;
  }>;
  createdAt: string;
  updatedAt: string;
  participant?: {
    id: string;
    fullName: string;
    nickName?: string | null;
    email: string;
    phoneCountryCode?: string | null;
    /** Full international number; the country code is already included. */
    phoneNumber?: string | null;
    /** libphonenumber check of phoneNumber; null = no number, undefined = older API build (unknown). */
    phoneValid?: boolean | null;
    birthdate?: string | null;
    gender?: string | null;
    nationality?: string | null;
    originCity?: string | null;
    originCountry?: string | null;
    originAddress?: string | null;
    currentCity?: string | null;
    currentCountry?: string | null;
    currentAddress?: string | null;
    emergencyContactName?: string | null;
    /** Full international number; the country code is already included. */
    emergencyContactPhone?: string | null;
    /** Same as phoneValid, for emergencyContactPhone. */
    emergencyContactPhoneValid?: boolean | null;
    emergencyContactCountryCode?: string | null;
    emergencyContactRelation?: string | null;
    tshirtSize?: string | null;
    medicalConditions?: string | null;
    educationLevel?: string | null;
    institution?: string | null;
    major?: string | null;
    organizations?: string | null;
    occupation?: string | null;
    instagramUsername?: string | null;
    linkedinUrl?: string | null;
    portfolioUrl?: string | null;
    knowledgeSource?: string | null;
    referralCode?: string | null;
    profilePictureUrl?: string | null;
    resumeUrl?: string | null;
  };
  program?: { id: string; name: string };
  /**
   * Structured submission form for the admin Edit-Submission feature.
   * Present only when the program has active form field definitions.
   */
  submissionForm?: {
    sections: SubmissionSectionAdmin[];
  };
};

export type ProgramAnnouncement = {
  id: string;
  programId: string;
  title: string;
  /** Public URL key: /announcements/<slug> on the participant site. */
  slug: string;
  content: string;
  category: string | null;
  targetAudience: string;
  sendEmail: boolean;
  isPinned: boolean;
  imageUrl: string | null;
  tags: string[];
  publishDate: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
};

export type PartnershipEnquiry = {
  id: string;
  brandId: string | null;
  programId: string | null;
  partnershipType: string;
  subCategory: string | null;
  fullName: string;
  email: string;
  whatsappNumber: string | null;
  company: string | null;
  subject: string | null;
  description: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
};

// GET :id returns the raw row, which additionally carries the internal
// admin-only fields (notes / who-and-when-handled) that the list endpoint
// deliberately omits.
export type PartnershipEnquiryDetail = PartnershipEnquiry & {
  notes: string | null;
  handledBy: string | null;
  handledAt: string | null;
};

export type ProgramSupportTicketStatus =
  | "open"
  | "in_progress"
  | "waiting_response"
  | "resolved"
  | "closed";

export type ProgramSupportTicketPriority = "low" | "normal" | "high" | "urgent";

export type ProgramSupportTicketAttachment = {
  fileId: string;
  fileName: string;
  fileUrl: string;
  mimeType?: string;
  uploadedAt?: string;
};

export type ProgramSupportTicketMessage = {
  id: string;
  message: string;
  isFromAdmin: boolean;
  isInternalNote: boolean;
  senderId: string;
  senderName: string;
  createdAt: string;
  attachments: ProgramSupportTicketAttachment[];
};

export type ProgramSupportTicketAssignee = {
  id: string;
  name: string | null;
};

export type ProgramSupportTicketLastMessage = {
  preview: string;
  isFromAdmin: boolean;
  createdAt: string;
};

export type ProgramSupportTicketSort = "recent" | "waiting";

export type ProgramSupportTicketCounts = Record<ProgramSupportTicketStatus | "all", number>;

export type ProgramSupportTicketSummary = {
  id: string;
  ticketNumber: string;
  category: string;
  subCategory: string | null;
  subject: string;
  status: ProgramSupportTicketStatus;
  priority: ProgramSupportTicketPriority;
  createdAt: string;
  updatedAt: string;
  lastMessageAt: string;
  participant: {
    id: string;
    fullName: string;
    email: string;
  } | null;
  // Newer API fields: optional so the dashboard tolerates the old API during a deploy.
  isPinned?: boolean;
  assignee?: ProgramSupportTicketAssignee | null;
  lastMessage?: ProgramSupportTicketLastMessage | null;
  awaitingReply?: boolean;
};

export type ProgramSupportTicketDetail = {
  id: string;
  ticketNumber: string;
  category: string;
  subCategory: string | null;
  subject: string;
  description: string;
  status: ProgramSupportTicketStatus;
  priority: ProgramSupportTicketPriority;
  resolution: string | null;
  closedReason: string | null;
  assignedTo: string | null;
  isPinned?: boolean;
  assignee?: ProgramSupportTicketAssignee | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  closedAt: string | null;
  participant: {
    id: string;
    fullName: string;
    email: string;
  } | null;
  messages: ProgramSupportTicketMessage[];
};

// ─── Admins ───────────────────────────────────────────────────────────────────

export type SupportAccessConfig = {
  isEnabled: boolean;
  hasSecret: boolean;
  updatedAt: string | null;
  lastRotatedAt: string | null;
  updatedByAdminId: string | null;
  participantPortalOrigin: string | null;
};

export type UpdateSupportAccessConfigInput = {
  isEnabled?: boolean;
  newSecret?: string;
};

export type CreateSupportImpersonationInput = {
  participantId?: string;
  participantEmail?: string;
  programId?: string;
  // Super Admin full flow only; a read-only support view never sends it.
  supportSecret?: string;
  reason: string;
};

export type CreateSupportImpersonationResponse = {
  loginUrl: string;
  expiresAt: string;
  participantEmail: string;
};

export function listAdmins(params?: {
  page?: number;
  limit?: number;
  search?: string;
  roleId?: string;
  brandId?: string;
  programId?: string;
}): Promise<Paginated<Admin>> {
  const q = new URLSearchParams();
  if (params?.page) q.set("page", String(params.page));
  if (params?.limit) q.set("limit", String(params.limit));
  if (params?.search) q.set("search", params.search);
  if (params?.roleId) q.set("roleId", params.roleId);
  if (params?.brandId) q.set("brandId", params.brandId);
  if (params?.programId) q.set("programId", params.programId);
  return requestPaginated<Admin>(`/admins?${q}`);
}

export function getAdmin(id: string): Promise<Admin> {
  return request<Admin>(`/admins/${id}`);
}

export function updateAdmin(id: string, input: UpdateAdminInput): Promise<Admin> {
  return request<Admin>(`/admins/${id}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deleteAdmin(id: string): Promise<void> {
  return request<void>(`/admins/${id}`, { method: "DELETE" });
}

// ─── Admin access requests ────────────────────────────────────────────────────

export type AccessRequestProgram = { id: string; name: string; brandName: string };
export type AccessRequestOptions = {
  divisions: Array<{ key: string; label: string }>;
  programs: AccessRequestProgram[];
};
export type AccessRequestStatus = "pending" | "approved" | "rejected";
export type CreateAccessRequestInput = {
  fullName: string;
  email: string;
  whatsapp?: string;
  division: string;
  programIds: string[];
  note?: string;
  turnstileToken?: string;
};
export type AccessRequest = {
  id: string;
  fullName: string;
  email: string;
  whatsapp: string | null;
  division: string;
  divisionLabel: string;
  defaultRoleId: string | null;
  defaultRoleName: string | null;
  requestedPrograms: AccessRequestProgram[];
  note: string | null;
  status: AccessRequestStatus;
  createdAt: string;
  reviewedAt: string | null;
  reviewedByName: string | null;
  rejectReason: string | null;
  existingAdminId: string | null;
  /** Names of brands where this email already has a participant account. */
  participantBrands: string[];
};

export type ApproveAccessRequestResult = {
  adminId: string;
  roleId: string;
  programIds: string[];
  /** False when the account was created but the invite email could not be sent. */
  emailSent: boolean;
};

/** Unauthenticated call for the public request-access / set-password pages: no bearer token, no login redirect. */
async function publicRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(buildApiUrl(path), {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers as Record<string, string> | undefined) },
  });
  if (!res.ok) {
    const { message, errorCode, fieldErrors } = await readErrorBody(res);
    throw new ApiError(message, res.status, errorCode, fieldErrors);
  }
  const payload = await res.json().catch(() => undefined);
  return (payload && typeof payload === "object" && "data" in payload ? payload.data : payload) as T;
}

export function getAccessRequestOptions(): Promise<AccessRequestOptions> {
  return publicRequest<AccessRequestOptions>("/admin-access-requests/options");
}

/** Cloudflare Turnstile site key (public, same for every brand); null when the API has none configured. */
export async function getTurnstileSiteKey(): Promise<string | null> {
  const context = await publicRequest<{ turnstileSiteKey?: string | null }>("/auth/context");
  return context?.turnstileSiteKey || null;
}

/** The Turnstile token rides in a header (the API's ValidationPipe rejects unknown body fields on other routes). */
export function submitAccessRequest(
  input: CreateAccessRequestInput,
  turnstileToken?: string | null,
): Promise<{ submitted: true }> {
  return publicRequest<{ submitted: true }>("/admin-access-requests", {
    method: "POST",
    body: JSON.stringify(input),
    ...(turnstileToken ? { headers: { "x-turnstile-token": turnstileToken } } : {}),
  });
}

/** Uses the existing public POST /auth/reset-password (token from the emailed link). */
export function setPasswordWithToken(token: string, password: string): Promise<unknown> {
  return publicRequest<unknown>("/auth/reset-password", {
    method: "POST",
    body: JSON.stringify({ token, password }),
  });
}

/** Signed-in admin changes their own password; the API signs every other session out. 400 = wrong current password. */
export function changeOwnPassword(currentPassword: string, newPassword: string): Promise<{ ok: true }> {
  return request<{ ok: true }>("/auth/admin/change-password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

/** Always resolves `{ submitted: true }` whether or not the email is an admin (the API never says). */
export function requestAdminPasswordReset(
  email: string,
  turnstileToken?: string | null,
): Promise<{ submitted: true }> {
  return publicRequest<{ submitted: true }>("/auth/admin/forgot-password", {
    method: "POST",
    body: JSON.stringify({ email }),
    ...(turnstileToken ? { headers: { "x-turnstile-token": turnstileToken } } : {}),
  });
}

export async function listAccessRequests(status: AccessRequestStatus): Promise<AccessRequest[]> {
  const result = await request<AccessRequest[] | { items?: AccessRequest[] }>(
    `/admin/access-requests?status=${status}`,
  );
  return Array.isArray(result) ? result : (result?.items ?? []);
}

export function getPendingAccessRequestCount(): Promise<{ count: number }> {
  return request<{ count: number }>("/admin/access-requests/pending-count");
}

export function approveAccessRequest(
  id: string,
  input: { roleId: string; programIds: string[] },
): Promise<ApproveAccessRequestResult> {
  return request<ApproveAccessRequestResult>(`/admin/access-requests/${id}/approve`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function rejectAccessRequest(id: string, reason?: string): Promise<unknown> {
  return request<unknown>(`/admin/access-requests/${id}/reject`, {
    method: "POST",
    body: JSON.stringify(reason ? { reason } : {}),
  });
}

export type InviteAdminInput = { fullName: string; email: string; roleId: string; programIds: string[] };
export type InviteAdminResult = ApproveAccessRequestResult;
export type InviteCheckResult = { existingAdminId: string | null; participantBrands: string[] };

/** Creates the admin with no password and emails a single-use set-password link. */
export function inviteAdmin(input: InviteAdminInput): Promise<InviteAdminResult> {
  return request<InviteAdminResult>("/admins/invite", { method: "POST", body: JSON.stringify(input) });
}

export function checkAdminInvite(email: string): Promise<InviteCheckResult> {
  return request<InviteCheckResult>(`/admins/invite-check?${new URLSearchParams({ email })}`);
}

export function sendAdminPasswordLink(id: string): Promise<{ ok: true; adminId: string }> {
  return request<{ ok: true; adminId: string }>(`/admins/${id}/send-password-link`, { method: "POST" });
}

export function listAdminRoles(params?: {
  programId?: string;
  search?: string;
}): Promise<AdminRole[]> {
  const q = new URLSearchParams();
  if (params?.programId) q.set("programId", params.programId);
  if (params?.search) q.set("search", params.search);
  return request<AdminRole[]>(`/admin-roles${q.size > 0 ? `?${q.toString()}` : ""}`);
}

export function createAdminRole(input: CreateAdminRoleInput): Promise<AdminRole> {
  return request<AdminRole>("/admin-roles", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateAdminRole(id: string, input: UpdateAdminRoleInput): Promise<AdminRole> {
  return request<AdminRole>(`/admin-roles/${id}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deleteAdminRole(id: string): Promise<{ message: string }> {
  return request<{ message: string }>(`/admin-roles/${id}`, {
    method: "DELETE",
  });
}

export function getSupportAccessConfig(): Promise<SupportAccessConfig> {
  return request<SupportAccessConfig>("/admins/support-access/config");
}

export function updateSupportAccessConfig(
  input: UpdateSupportAccessConfigInput,
): Promise<SupportAccessConfig> {
  return request<SupportAccessConfig>("/admins/support-access/config", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function createSupportImpersonation(
  input: CreateSupportImpersonationInput,
): Promise<CreateSupportImpersonationResponse> {
  return request<CreateSupportImpersonationResponse>("/admins/support-access/impersonations", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

// ─── Maintenance ──────────────────────────────────────────────────────────────

export function clearAllCache(): Promise<{ message: string; timestamp: string }> {
  return request<{ message: string; timestamp: string }>("/cache/clear", {
    method: "DELETE",
  });
}

export function purgeQueues(): Promise<{
  message: string;
  queues: { queue: string; purged: number }[];
  timestamp: string;
}> {
  return request("/queue/purge", { method: "DELETE" });
}

// ─── Users ────────────────────────────────────────────────────────────────────

export function listUsers(params?: {
  brandId?: string;
  role?: string;
  skip?: number;
  take?: number;
}): Promise<User[]> {
  const q = new URLSearchParams();
  if (params?.brandId) q.set("brandId", params.brandId);
  if (params?.role) q.set("role", params.role);
  if (params?.skip !== undefined) q.set("skip", String(params.skip));
  if (params?.take !== undefined) q.set("take", String(params.take));
  return request<User[]>(`/users?${q}`);
}

export function getUser(id: string, brandId?: string): Promise<User> {
  const q = brandId ? `?brandId=${brandId}` : "";
  return request<User>(`/users/${id}${q}`);
}

export function createUser(data: {
  brandId: string;
  email: string;
  password: string;
}): Promise<User> {
  return request<User>("/users", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export function activateUser(id: string, brandId: string): Promise<User> {
  return request<User>(`/users/${id}/activate?brandId=${encodeURIComponent(brandId)}`, {
    method: 'PATCH',
  });
}

export function deactivateUser(id: string, brandId: string): Promise<User> {
  return request<User>(`/users/${id}/deactivate?brandId=${encodeURIComponent(brandId)}`, {
    method: 'PATCH',
  });
}

export function resendVerificationEmail(
  email: string,
  brandSlug: string,
): Promise<{ success: boolean; message: string }> {
  const baseUrl = process.env.NEXT_PUBLIC_API_URL;
  if (!baseUrl) throw new Error('NEXT_PUBLIC_API_URL is not configured.');

  return fetch(`${baseUrl}/auth/resend-verification`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-brand-domain': brandSlug,
      // Lets the API's Turnstile guard recognise a verified admin session and skip the challenge.
      Authorization: `Bearer ${getAccessToken()}`,
    },
    body: JSON.stringify({ email }),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(
        Array.isArray(body.message)
          ? body.message.join(', ')
          : body.message ?? `Request failed with status ${res.status}.`,
      );
    }
    return res.json();
  });
}

// ─── Analytics ────────────────────────────────────────────────────────────────

export function getAdminAnalytics(brandId?: string): Promise<AdminAnalytics> {
  const q = brandId ? `?brandId=${brandId}` : "";
  return request<AdminAnalytics>(`/stats/admin/analytics${q}`);
}

export async function getPlatformMetricsSnapshot(): Promise<PlatformMetricsSnapshot> {
  const raw = await requestText("/metrics");
  return { raw };
}

export function getProgramDashboardAnalytics(programId: string): Promise<ProgramDashboardAnalytics> {
  return request<ProgramDashboardAnalytics>(`/stats/admin/programs/${encodeURIComponent(programId)}/dashboard`);
}

export type ProgramAnalytics = {
  participants: {
    funnel: Array<{ stage: string; count: number; pct: number }>;
    byCategory: Array<{ category: string; count: number; pct: number }>;
    byEducation: Array<{ level: string; count: number; pct: number }>;
    topInstitutions: Array<{ name: string; count: number }>;
  };
  payments: {
    kpis: {
      totalInvoices: number;
      paidCount: number;
      processingCount: number;
      unpaidCount: number;
      failedCount: number;
      cancelledCount: number;
      totalRevenueIdr: number;
      totalRevenueUsd: number;
      conversionRate: number;
    };
    revenueByMonth: Array<{ label: string; idr: number; usd: number }>;
    byTier: Array<{ name: string; paidCount: number; totalAmount: number; currency: string }>;
    byPaymentMethod: Array<{ method: string; count: number }>;
    countriesByStatus: Array<{ country: string; paid: number; processing: number; unpaid: number; failed: number; cancelled: number; total: number }>;
    paidCountriesByTier: {
      tiers: Array<{ key: string; label: string; feeType: string }>;
      rows: Array<{ country: string; total: number; byTier: Record<string, number> }>;
    };
  };
};

export type AnalyticsFilters = {
  dateFrom?: string;
  dateTo?: string;
  payDateFrom?: string;
  payDateTo?: string;
  appStatuses?: string[];
  appCategory?: string;
  paymentStatuses?: string[];
  currency?: string;
};

export function getProgramAnalytics(programId: string, filters?: AnalyticsFilters): Promise<ProgramAnalytics> {
  const p = new URLSearchParams();
  if (filters?.dateFrom) p.set('dateFrom', filters.dateFrom);
  if (filters?.dateTo) p.set('dateTo', filters.dateTo);
  if (filters?.payDateFrom) p.set('payDateFrom', filters.payDateFrom);
  if (filters?.payDateTo) p.set('payDateTo', filters.payDateTo);
  if (filters?.appStatuses?.length) p.set('appStatuses', filters.appStatuses.join(','));
  if (filters?.appCategory) p.set('appCategory', filters.appCategory);
  if (filters?.paymentStatuses?.length) p.set('paymentStatuses', filters.paymentStatuses.join(','));
  if (filters?.currency) p.set('currency', filters.currency);
  const qs = p.toString();
  return request<ProgramAnalytics>(
    `/stats/admin/programs/${encodeURIComponent(programId)}/analytics${qs ? `?${qs}` : ''}`,
  );
}

// ─── Participant Analytics — Detail Pages ─────────────────────────────────────

export type CrossTabResult = {
  columns: string[];
  rows: { key: string; total: number; cells: Record<string, number> }[];
  columnTotals: Record<string, number>;
  grandTotal: number;
};

export type SourceAccountEntry = {
  name: string | null; // null = unnamed/blank
  count: number;
};

export type SourceAccountBreakdown = {
  source: string; // matches a distribution[].source key
  accounts: SourceAccountEntry[]; // named accounts sorted count desc, unnamed last
};

export type KnowledgeSourceAnalyticsResponse = {
  summary: {
    total: number;
    withKnownSource: number;
    topChannel: string | null;
    topChannelPct: number | null;
    pctNotSpecified: number;
  };
  distribution: { source: string; count: number }[];
  countryBySource: CrossTabResult;
  accountsBySource: SourceAccountBreakdown[]; // only sources with at least one named account
};

export type NationalityAnalyticsResponse = {
  summary: {
    total: number;
    distinctCountries: number;
    topCountry: string | null;
    topCountryPct: number | null;
    pctNotSpecified: number;
  };
  distribution: { country: string; count: number }[];
  countryByGender: CrossTabResult;
};

export type GenderAnalyticsResponse = {
  summary: {
    total: number;
    pctMale: number;
    pctFemale: number;
    pctNotSpecified: number;
  };
  distribution: { gender: string; count: number }[];
  genderByAge: CrossTabResult;
};

export type AgeAnalyticsResponse = {
  summary: {
    total: number;
    dominantBand: string | null;
    dominantBandPct: number | null;
    activeBands: number;
    pctUnknown: number;
  };
  distribution: { band: string; count: number }[];
  ageByNationality: CrossTabResult;
};

export type RegistrationsAnalyticsResponse = {
  summary: {
    total: number;
    peakDay: string | null;
    peakDayCount: number;
    avgPerDay: number;
    firstRegistration: string | null;
    lastRegistration: string | null;
  };
  dailyTrend: { day: string; count: number }[];
  monthlyTotals: { month: string; count: number }[];
  byCountry: { country: string; count: number }[];
  bySource: { source: string; count: number }[];
};

export type AmbassadorsAnalyticsResponse = {
  summary: {
    totalAmbassadors: number;
    totalReferred: number;
    avgReferrals: number;
    topAmbassador: { name: string; count: number } | null;
  };
  leaderboard: { name: string; totalReferrals: number; successfulReferrals: number }[];
};

export function getKnowledgeSourceAnalytics(
  programId: string,
): Promise<KnowledgeSourceAnalyticsResponse> {
  return request<KnowledgeSourceAnalyticsResponse>(
    `/stats/admin/programs/${encodeURIComponent(programId)}/analytics/knowledge-source`,
  );
}

export function getNationalityAnalytics(
  programId: string,
): Promise<NationalityAnalyticsResponse> {
  return request<NationalityAnalyticsResponse>(
    `/stats/admin/programs/${encodeURIComponent(programId)}/analytics/nationality`,
  );
}

export function getGenderAnalytics(programId: string): Promise<GenderAnalyticsResponse> {
  return request<GenderAnalyticsResponse>(
    `/stats/admin/programs/${encodeURIComponent(programId)}/analytics/gender`,
  );
}

export function getAgeAnalytics(programId: string): Promise<AgeAnalyticsResponse> {
  return request<AgeAnalyticsResponse>(
    `/stats/admin/programs/${encodeURIComponent(programId)}/analytics/age`,
  );
}

export function getRegistrationsAnalytics(
  programId: string,
): Promise<RegistrationsAnalyticsResponse> {
  return request<RegistrationsAnalyticsResponse>(
    `/stats/admin/programs/${encodeURIComponent(programId)}/analytics/registrations`,
  );
}

export function getAmbassadorsAnalytics(
  programId: string,
): Promise<AmbassadorsAnalyticsResponse> {
  return request<AmbassadorsAnalyticsResponse>(
    `/stats/admin/programs/${encodeURIComponent(programId)}/analytics/ambassadors`,
  );
}

// ─── Program Config ───────────────────────────────────────────────────────────

export type ProgramConfig = {
  id: string;
  isActive: boolean;
  allowRegistration: boolean;
  requireEmailVerification: boolean;
  usdInIdr: number | null;
  /** ISO instant after which applicants can see their Fully Funded result; null = not scheduled. */
  fundingResultsAnnouncedAt?: string | null;
  /** Opt-in: email applicants their FF result once the announcement date has passed. */
  fundingResultEmailsEnabled?: boolean;
};

export function getProgramConfig(programId: string): Promise<ProgramConfig> {
  return request<ProgramConfig>(`/programs/${programId}?include=basic`);
}

export function updateProgramConfig(
  programId: string,
  input: Partial<Omit<ProgramConfig, "id" | "usdInIdr">>,
): Promise<ProgramConfig> {
  return request<ProgramConfig>(`/programs/${programId}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

// ─── Exchange Rate ────────────────────────────────────────────────────────────

export type ExchangeRate = {
  programId: string;
  usdInIdr: number | null;
  source: "program" | "unset";
  updatedAt: string;
};

export type ExchangeRateHistoryItem = {
  id: string;
  oldRate: number;
  newRate: number;
  changedBy: string;
  reason?: string;
  createdAt: string;
};

export type ExchangeRateHistory = {
  history: ExchangeRateHistoryItem[];
  total: number;
};

export function getExchangeRate(programId: string): Promise<ExchangeRate> {
  return request<ExchangeRate>(`/programs/${programId}/exchange-rate`);
}

export function updateExchangeRate(
  programId: string,
  usdInIdr: number,
  reason?: string,
): Promise<ExchangeRate> {
  return request<ExchangeRate>(`/programs/${programId}/exchange-rate`, {
    method: "PUT",
    body: JSON.stringify({ usdInIdr, reason }),
  });
}

export function getExchangeRateHistory(
  programId: string,
  page = 1,
  limit = 20,
): Promise<ExchangeRateHistory> {
  return request<ExchangeRateHistory>(
    `/programs/${programId}/exchange-rate/history?page=${page}&limit=${limit}`,
  );
}

// ─── Program Content — FAQs ──────────────────────────────────────────────────

export function listProgramFaqs(programId: string): Promise<ProgramFaq[]> {
  return request<ProgramFaq[]>(`/programs/${programId}/faqs`);
}

export function createProgramFaq(
  programId: string,
  input: { question: string; answer: string; category?: string; order?: number },
): Promise<ProgramFaq> {
  return request<ProgramFaq>(`/programs/${programId}/faqs`, {
    method: "POST",
    body: JSON.stringify({ ...input, programId }),
  });
}

export function updateProgramFaq(
  id: string,
  input: { question?: string; answer?: string; category?: string; order?: number; isActive?: boolean },
): Promise<ProgramFaq> {
  return request<ProgramFaq>(`/programs/faqs/${id}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function deleteProgramFaq(id: string): Promise<void> {
  return request<void>(`/programs/faqs/${id}`, { method: "DELETE" });
}

// ─── Program Content — Awards ────────────────────────────────────────────────

export type ProgramAward = {
  id: string;
  programId: string;
  name: string;
  description: string | null;
  category: string | null;
  tier: string | null;
  tags: string[];
  winnerCount: number | null;
  color: string | null;
  iconUrl: string | null;
  badgeUrl: string | null;
  isActive: boolean;
  order: number;
  createdAt: string;
  updatedAt: string;
};

export type ProgramAwardInput = Partial<Omit<ProgramAward, "id" | "programId" | "createdAt" | "updatedAt">>;

export function listProgramAwards(programId: string): Promise<ProgramAward[]> {
  return request<ProgramAward[]>(`/admin/programs/${programId}/awards`);
}

export function createProgramAward(
  programId: string,
  input: ProgramAwardInput & { name: string },
): Promise<ProgramAward> {
  return request<ProgramAward>(`/admin/programs/${programId}/awards`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateProgramAward(programId: string, awardId: string, input: ProgramAwardInput): Promise<ProgramAward> {
  return request<ProgramAward>(`/admin/programs/${programId}/awards/${awardId}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deleteProgramAward(programId: string, awardId: string): Promise<void> {
  return request<void>(`/admin/programs/${programId}/awards/${awardId}`, { method: "DELETE" });
}

// ─── Program Content — Speakers ──────────────────────────────────────────────

export function listProgramSpeakers(programId: string): Promise<ProgramSpeaker[]> {
  return request<ProgramSpeaker[]>(`/programs/${programId}/speakers`);
}

export function createProgramSpeaker(
  programId: string,
  input: {
    name: string;
    title?: string;
    organization?: string;
    bio?: string;
    email?: string;
    linkedinUrl?: string;
    order?: number;
    photo?: File;
  },
): Promise<ProgramSpeaker> {
  const fd = new FormData();
  fd.set("programId", programId);
  fd.set("name", input.name);
  if (input.title) fd.set("title", input.title);
  if (input.organization) fd.set("organization", input.organization);
  if (input.bio) fd.set("bio", input.bio);
  if (input.email) fd.set("email", input.email);
  if (input.linkedinUrl) fd.set("linkedinUrl", input.linkedinUrl);
  if (input.order !== undefined) fd.set("order", String(input.order));
  if (input.photo) fd.set("photo", input.photo);
  return request<ProgramSpeaker>(`/programs/${programId}/speakers`, {
    method: "POST",
    body: fd,
  });
}

export function updateProgramSpeaker(
  id: string,
  input: {
    name?: string;
    title?: string;
    organization?: string;
    bio?: string;
    email?: string;
    linkedinUrl?: string;
    order?: number;
    photo?: File;
  },
): Promise<ProgramSpeaker> {
  const fd = new FormData();
  if (input.name) fd.set("name", input.name);
  if (input.title !== undefined) fd.set("title", input.title);
  if (input.organization !== undefined) fd.set("organization", input.organization);
  if (input.bio !== undefined) fd.set("bio", input.bio);
  if (input.email !== undefined) fd.set("email", input.email);
  if (input.linkedinUrl !== undefined) fd.set("linkedinUrl", input.linkedinUrl);
  if (input.order !== undefined) fd.set("order", String(input.order));
  if (input.photo) fd.set("photo", input.photo);
  return request<ProgramSpeaker>(`/programs/speakers/${id}`, {
    method: "PUT",
    body: fd,
  });
}

export function deleteProgramSpeaker(id: string): Promise<void> {
  return request<void>(`/programs/speakers/${id}`, { method: "DELETE" });
}

// ─── Program Content — Testimonials ──────────────────────────────────────────

export function listProgramTestimonials(programId: string): Promise<ProgramTestimonial[]> {
  return request<ProgramTestimonial[]>(`/programs/${programId}/testimonials`);
}

export function createProgramTestimonial(
  programId: string,
  input: {
    name: string;
    role?: string;
    company?: string;
    testimonial: string;
    avatarUrl?: string;
    type?: string;
    videoUrl?: string;
    thumbnailUrl?: string | null;
    isActive?: boolean;
    order?: number;
    brandId?: string;
    category?: string;
    alumniYear?: number | null;
  },
): Promise<ProgramTestimonial> {
  return request<ProgramTestimonial>(`/programs/${programId}/testimonials`, {
    method: "POST",
    body: JSON.stringify({ ...input, programId }),
  });
}

export function updateProgramTestimonial(
  id: string,
  input: {
    name?: string;
    role?: string;
    company?: string;
    testimonial?: string;
    avatarUrl?: string;
    type?: string;
    videoUrl?: string;
    thumbnailUrl?: string | null;
    isActive?: boolean;
    // No brandId: the API refuses moving a testimonial to another brand on update.
    category?: string;
    alumniYear?: number | null;
  },
): Promise<ProgramTestimonial> {
  return request<ProgramTestimonial>(`/programs/testimonials/${id}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function deleteProgramTestimonial(id: string): Promise<void> {
  return request<void>(`/programs/testimonials/${id}`, { method: "DELETE" });
}

// ─── Program Content — Timeline ───────────────────────────────────────────────

export function listProgramTimeline(programId: string): Promise<ProgramTimeline[]> {
  return request<unknown[]>(`/programs/${programId}/timeline`).then((items) =>
    Array.isArray(items) ? items.map((item) => normalizeProgramTimeline(item)) : [],
  );
}

export function createProgramTimelineItem(
  programId: string,
  input: { title: string; description?: string; date: string; endDate?: string; order?: number; type?: string },
): Promise<ProgramTimeline> {
  return request<unknown>(`/programs/${programId}/timeline`, {
    method: "POST",
    body: JSON.stringify({ ...input, programId }),
  }).then((item) => normalizeProgramTimeline(item));
}

export function updateProgramTimelineItem(
  id: string,
  input: Partial<ProgramTimeline>,
): Promise<ProgramTimeline> {
  return request<unknown>(`/programs/timeline/${id}`, {
    method: "PUT",
    body: JSON.stringify(input),
  }).then((item) => normalizeProgramTimeline(item));
}

export function deleteProgramTimelineItem(id: string): Promise<void> {
  return request<void>(`/programs/timeline/${id}`, { method: "DELETE" });
}

// ─── Program Content — Schedule/Rundowns ─────────────────────────────────────

export function listProgramSchedules(programId: string): Promise<ProgramSchedule[]> {
  return request<ProgramSchedule[]>(`/programs/${programId}/schedules`);
}

export function createProgramSchedule(
  programId: string,
  input: {
    day: string;
    activity: string;
    description?: string;
    startTime?: string;
    endTime?: string;
    location?: string;
    speaker?: string;
    order?: number;
  },
): Promise<ProgramSchedule> {
  return request<ProgramSchedule>(`/programs/${programId}/schedules`, {
    method: "POST",
    body: JSON.stringify({ ...input, programId }),
  });
}

export function updateProgramSchedule(
  id: string,
  input: Partial<{
    day: string;
    activity: string;
    description: string;
    startTime: string;
    endTime: string;
    location: string;
    speaker: string;
    order: number;
    isActive: boolean;
  }>,
): Promise<ProgramSchedule> {
  return request<ProgramSchedule>(`/programs/schedules/${id}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function deleteProgramSchedule(id: string): Promise<void> {
  return request<void>(`/programs/schedules/${id}`, { method: "DELETE" });
}

// ─── Program Content — Gallery/Photos ────────────────────────────────────────

export function listProgramGallery(programId: string): Promise<ProgramGalleryItem[]> {
  return request<ProgramGalleryItem[]>(`/programs/${programId}/gallery`);
}

// Gallery creates/updates upload the image via the presigned flow first, then
// submit the resulting public URL as JSON. Callers pass `userId` and `brandId`
// so the upload can be scoped correctly — typically sourced from useAuth().
export async function createProgramGalleryItem(
  programId: string,
  input: {
    title?: string;
    description?: string;
    year?: number;
    order?: number;
    image?: File;
    imageUrl?: string;
    userId?: string;
    brandId?: string;
  },
): Promise<ProgramGalleryItem> {
  let imageUrl = input.imageUrl;
  if (input.image) {
    if (!input.userId || !input.brandId) {
      throw new Error("userId and brandId are required when uploading a new image.");
    }
    const upload = await uploadFileViaPresignedUrl(input.image, {
      userId: input.userId,
      brandId: input.brandId,
      bucket: "gallery",
      programId,
      assetType: "gallery",
    });
    if (!upload.publicUrl) {
      throw new Error("Upload succeeded but no public URL was returned.");
    }
    imageUrl = upload.publicUrl;
  }
  if (!imageUrl) {
    throw new Error("Either an image file or image URL is required.");
  }
  return request<ProgramGalleryItem>(`/programs/${programId}/gallery`, {
    method: "POST",
    body: JSON.stringify({
      programId,
      imageUrl,
      title: input.title,
      description: input.description,
      year: input.year,
      order: input.order,
    }),
  });
}

export async function updateProgramGalleryItem(
  id: string,
  input: Partial<Omit<ProgramGalleryItem, "id" | "programId" | "imageUrl">> & {
    image?: File;
    imageUrl?: string;
    userId?: string;
    brandId?: string;
    // Forwarded so the uploaded file is stamped with the PROGRAM's brand.
    // Without it the API falls back to the uploader's JWT home brand, so a
    // multi-brand admin replacing an image filed it under their own brand and
    // it stopped appearing in this program's media. createProgramGalleryItem
    // already passes this; update did not.
    programId?: string;
  },
): Promise<ProgramGalleryItem> {
  let imageUrl: string | undefined = input.imageUrl;
  if (input.image) {
    if (!input.userId || !input.brandId) {
      throw new Error("userId and brandId are required when uploading a new image.");
    }
    const upload = await uploadFileViaPresignedUrl(input.image, {
      userId: input.userId,
      brandId: input.brandId,
      bucket: "gallery",
      programId: input.programId,
      assetType: "gallery",
    });
    if (!upload.publicUrl) {
      throw new Error("Upload succeeded but no public URL was returned.");
    }
    imageUrl = upload.publicUrl;
  }
  const { image: _image, userId: _userId, brandId: _brandId, programId: _programId, ...rest } = input;
  void _image;
  void _userId;
  void _brandId;
  void _programId;
  return request<ProgramGalleryItem>(`/programs/gallery/${id}`, {
    method: "PUT",
    body: JSON.stringify({
      ...rest,
      ...(imageUrl ? { imageUrl } : {}),
    }),
  });
}

export function deleteProgramGalleryItem(id: string): Promise<void> {
  return request<void>(`/programs/gallery/${id}`, { method: "DELETE" });
}

// ─── Payment Methods ──────────────────────────────────────────────────────────

export function listPaymentMethods(): Promise<PaymentMethod[]> {
  return request<PaymentMethod[]>("/admin/payments/methods");
}

export function createPaymentMethod(input: Partial<PaymentMethod> & { name: string; code: string }): Promise<PaymentMethod> {
  const payload: Record<string, unknown> = { ...input };
  if (typeof payload.type === "string") {
    const normalized = payload.type.trim().toLowerCase();
    payload.type = normalized === "automatic" ? "automatic" : "manual";
  }
  return request<PaymentMethod>("/admin/payments/methods", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updatePaymentMethod(id: string, input: Partial<PaymentMethod>): Promise<PaymentMethod> {
  const payload: Record<string, unknown> = { ...input };
  if (typeof payload.type === "string") {
    const normalized = payload.type.trim().toLowerCase();
    payload.type = normalized === "automatic" ? "automatic" : "manual";
  }
  return request<PaymentMethod>(`/admin/payments/methods/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

// Create/update a payment method with an optional icon file. The icon is
// uploaded via the presigned-URL flow first, then the resulting public URL is
// written to the `icon` field — matching the Go entity and the NestJS
// controller's UUID→URL resolver. Mirrors the gallery-item pattern.
export async function createPaymentMethodWithIcon(
  input: Partial<PaymentMethod> & {
    name: string;
    code: string;
    iconFile?: File;
    userId?: string;
    brandId?: string;
  },
): Promise<PaymentMethod> {
  const { iconFile, userId, brandId, ...rest } = input;
  const payload: Record<string, unknown> = { ...rest };
  if (typeof payload.type === "string") {
    const normalized = payload.type.trim().toLowerCase();
    payload.type = normalized === "automatic" ? "automatic" : "manual";
  }
  if (iconFile) {
    if (!userId || !brandId) {
      throw new Error("userId and brandId are required when uploading an icon.");
    }
    const upload = await uploadFileViaPresignedUrl(iconFile, {
      userId,
      brandId,
      bucket: "payment_methods",
      assetType: "payment-method-icon",
    });
    if (!upload.publicUrl) {
      throw new Error("Upload succeeded but no public URL was returned.");
    }
    payload.icon = upload.fileId || upload.publicUrl;
  }
  return request<PaymentMethod>("/admin/payments/methods", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function updatePaymentMethodWithIcon(
  id: string,
  input: Partial<PaymentMethod> & {
    iconFile?: File;
    userId?: string;
    brandId?: string;
  },
): Promise<PaymentMethod> {
  const { iconFile, userId, brandId, ...rest } = input;
  const payload: Record<string, unknown> = { ...rest };
  if (typeof payload.type === "string") {
    const normalized = payload.type.trim().toLowerCase();
    payload.type = normalized === "automatic" ? "automatic" : "manual";
  }
  if (iconFile) {
    if (!userId || !brandId) {
      throw new Error("userId and brandId are required when uploading an icon.");
    }
    const upload = await uploadFileViaPresignedUrl(iconFile, {
      userId,
      brandId,
      bucket: "payment_methods",
      assetType: "payment-method-icon",
    });
    if (!upload.publicUrl) {
      throw new Error("Upload succeeded but no public URL was returned.");
    }
    payload.icon = upload.fileId || upload.publicUrl;
  }
  return request<PaymentMethod>(`/admin/payments/methods/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export function deletePaymentMethod(id: string): Promise<void> {
  return request<void>(`/admin/payments/methods/${id}`, { method: "DELETE" });
}

// ─── Program Payment Methods (per-program overlay) ───────────────────────────
// Mirrors the Go ProgramMethodView merged read model (see
// services/payment/internal/domain/repositories/program_payment_method_repository.go).
// Master (read-only, never overridden per-program) fields sit alongside the
// resolved (overlay-or-master) fields and per-field override flags so the
// admin UI can tell which values are program-specific vs. inherited.
export type ProgramPaymentMethod = {
  id: string;
  name: string;
  type: PaymentMethodType;
  code: string;
  is_active: boolean;
  display_name: string;
  icon: string;
  // --- Automatic Payment Fields (master-only, never overridden) ---
  gateway_name: string;
  gateway_type: string;
  // --- Manual Payment Fields (master-only, never overridden) ---
  bank_name: string;
  account_number: string;
  account_name: string;
  requires_proof: boolean;
  // --- Configuration (master-only) ---
  config: PaymentMethodFeeConfig;
  // --- Program context ---
  program_id: string;
  /** True if the program has ≥1 overlay row (see fallback contract). */
  is_configured: boolean;
  // --- Resolved (overlay-or-master) fields ---
  is_enabled: boolean;
  description: string;
  instructions: string;
  admin_instructions: string;
  sort_order: number;
  // --- Per-field override flags ---
  has_description_override: boolean;
  has_instructions_override: boolean;
  has_admin_instructions_override: boolean;
  created_at: string;
  updated_at: string;
};

// One row of a program payment method override write. PUT is full-replace:
// a nil/omitted override field clears that override (reverts to master).
// Always send real values for is_enabled/sort_order; send null for an
// override field the admin has not explicitly turned on for this program.
export type ProgramMethodOverride = {
  payment_method_id: string;
  is_enabled: boolean;
  description_override: string | null;
  instructions_override: string | null;
  admin_instructions_override: string | null;
  sort_order: number;
};

// Both the single and bulk upsert routes proxy the Go service, which responds
// with `{"status": "success"}` rather than the updated merged list — callers
// should re-fetch via listProgramPaymentMethods() after a successful write.
export type ProgramMethodWriteResult = {
  status: string;
};

export function listProgramPaymentMethods(programId: string): Promise<ProgramPaymentMethod[]> {
  return request<ProgramPaymentMethod[]>(`/admin/payments/programs/${programId}/methods`);
}

export function updateProgramPaymentMethod(
  programId: string,
  methodId: string,
  override: Omit<ProgramMethodOverride, "payment_method_id">,
): Promise<ProgramMethodWriteResult> {
  return request<ProgramMethodWriteResult>(`/admin/payments/programs/${programId}/methods/${methodId}`, {
    method: "PUT",
    body: JSON.stringify(override),
  });
}

export function bulkUpsertProgramPaymentMethods(
  programId: string,
  methods: ProgramMethodOverride[],
): Promise<ProgramMethodWriteResult> {
  return request<ProgramMethodWriteResult>(`/admin/payments/programs/${programId}/methods`, {
    method: "PUT",
    body: JSON.stringify({ methods }),
  });
}

// ─── Payment Gateway Configs ─────────────────────────────────────────────────

export const SUPPORTED_GATEWAY_PROVIDERS = ["midtrans", "xendit", "stripe", "paypal"] as const;
export type GatewayProvider = typeof SUPPORTED_GATEWAY_PROVIDERS[number];
export type GatewayMode = "sandbox" | "production";

// Mirrors the Go GatewayConfig entity. GET responses come back with the
// credential fields MASKED (e.g. "****1234", "****" if too short to reveal a
// tail, or "" if never set) — see redactGatewayConfig/maskSecret in the
// payment service's gateway_config_handler.go. Never treat these as the real
// secret. On PUT, echoing the exact mask back for a field the admin didn't
// change tells the server to keep the stored value (keepSecretIfMasked).
export type GatewayConfig = {
  id: string;
  brand_id: string | null;
  program_id: string | null;
  provider: GatewayProvider;
  mode: GatewayMode;
  server_key: string;
  client_key: string;
  webhook_secret: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

export type CreateGatewayConfigInput = {
  provider: GatewayProvider;
  mode?: GatewayMode;
  server_key: string;
  client_key: string;
  webhook_secret?: string;
  is_active?: boolean;
  brand_id?: string;
  program_id?: string;
};

export type UpdateGatewayConfigInput = Partial<CreateGatewayConfigInput>;

export function listGatewayConfigs(): Promise<GatewayConfig[]> {
  return request<GatewayConfig[]>("/admin/payment-gateways");
}

export function getGatewayConfig(id: string): Promise<GatewayConfig> {
  return request<GatewayConfig>(`/admin/payment-gateways/${id}`);
}

export function createGatewayConfig(input: CreateGatewayConfigInput): Promise<GatewayConfig> {
  return request<GatewayConfig>("/admin/payment-gateways", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateGatewayConfig(id: string, input: UpdateGatewayConfigInput): Promise<GatewayConfig> {
  return request<GatewayConfig>(`/admin/payment-gateways/${id}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function setGatewayActive(id: string, is_active: boolean): Promise<GatewayConfig> {
  return request<GatewayConfig>(`/admin/payment-gateways/${id}/active`, {
    method: "PATCH",
    body: JSON.stringify({ is_active }),
  });
}

export function deleteGatewayConfig(id: string): Promise<void> {
  return request<void>(`/admin/payment-gateways/${id}`, { method: "DELETE" });
}

// ─── Applications / Submissions / Participants ────────────────────────────────

type ScoreStatusValue = "pending" | "scored" | "go_to_interview" | "rejected" | "finalist" | "not_selected";

/** The people-selecting filters shared by the list, the export and the email composer (mirrors ParticipantEmailFiltersDto). */
export type ApplicationFiltersInput = {
  status?: string;
  category?: string;
  search?: string;
  country?: string;
  registrationPaymentStatus?: string;
  programPaymentStatus?: string;
  startDate?: string;
  endDate?: string;
  fundingDecision?: "awarded" | "not_awarded" | "none";
  participationCategoryId?: string;
};

const APPLICATION_FILTER_KEYS = [
  "status", "category", "search", "country", "registrationPaymentStatus", "programPaymentStatus",
  "startDate", "endDate", "fundingDecision", "participationCategoryId",
] as const;

function setApplicationFilters(q: URLSearchParams, filters: ApplicationFiltersInput | undefined) {
  for (const key of APPLICATION_FILTER_KEYS) if (filters?.[key]) q.set(key, filters[key]);
}

export async function listApplications(params?: ApplicationFiltersInput & {
  programId?: string;
  participantId?: string;
  scoreStatus?: ScoreStatusValue | ScoreStatusValue[];
  sortBy?:
    | "updatedAt"
    | "createdAt"
    | "submittedAt"
    | "participantName"
    | "country"
    | "status"
    | "registrationPaymentStatus"
    | "programPaymentStatus"
    | "scoreTotal"
    | "scoreStatus";
  sortOrder?: "asc" | "desc";
  limit?: number;
  offset?: number;
  brandId?: string;
}): Promise<{ data: Application[]; total: number }> {
  const q = new URLSearchParams();
  if (params?.programId) q.set("programId", params.programId);
  if (params?.participantId) q.set("participantId", params.participantId);
  setApplicationFilters(q, params);
  if (params?.scoreStatus) q.set("scoreStatus", [params.scoreStatus].flat().join(","));
  if (params?.sortBy) q.set("sortBy", params.sortBy);
  if (params?.sortOrder) q.set("sortOrder", params.sortOrder);
  if (params?.limit !== undefined) q.set("limit", String(params.limit));
  if (params?.offset !== undefined) q.set("offset", String(params.offset));
  if (params?.brandId) q.set("brandId", params.brandId);
  const raw = await request<{ applications?: Application[]; data?: Application[]; total: number }>(`/applications?${q}`);
  return { data: raw.applications ?? raw.data ?? [], total: raw.total };
}

/**
 * Records (or clears, with `decision: null`) the Fully Funded result for the
 * given applications. The API silently skips self_funded, draft and deleted
 * rows, so `updated` can be lower than `applicationIds.length`.
 */
export function setApplicationsFundingDecision(
  programId: string,
  applicationIds: string[],
  decision: FundingDecision | null,
): Promise<{ updated: number }> {
  return request<{ updated: number }>(
    `/admin/programs/${encodeURIComponent(programId)}/applications/funding-decision`,
    { method: "POST", body: JSON.stringify({ applicationIds, decision }) },
  );
}

export type ParticipationCategoryOption = { id: string; name: string };

/** Active, non-deleted participation categories of a program (public endpoint). */
export async function listParticipationCategories(programId: string): Promise<ParticipationCategoryOption[]> {
  const rows = await request<Array<ParticipationCategoryOption & { isActive?: boolean; deletedAt?: string | null }>>(
    `/programs/${encodeURIComponent(programId)}/participation-categories`,
  );
  return rows.filter((c) => c.isActive !== false && !c.deletedAt).map(({ id, name }) => ({ id, name }));
}

function extractDownloadFilename(contentDisposition: string | null): string | null {
  if (!contentDisposition) return null;

  const utf8Match = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    return decodeURIComponent(utf8Match[1]);
  }

  const basicMatch = contentDisposition.match(/filename="?([^";]+)"?/i);
  return basicMatch?.[1] ?? null;
}

export async function exportApplicationsExcel(params: ApplicationFiltersInput & {
  brandId: string;
  programId?: string;
  scoreStatus?: ScoreStatusValue | ScoreStatusValue[];
}): Promise<void> {
  const q = new URLSearchParams();
  q.set("brandId", params.brandId);
  if (params.programId) q.set("programId", params.programId);
  setApplicationFilters(q, params);
  if (params.scoreStatus) q.set("scoreStatus", [params.scoreStatus].flat().join(","));

  const response = await fetch(buildApiUrl(`/applications/export?${q}`), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${getAccessToken()}`,
    },
  });

  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }

  const blob = await response.blob();
  const fileName =
    extractDownloadFilename(response.headers.get("content-disposition")) ??
    `applications-${new Date().toISOString().slice(0, 10)}.xlsx`;

  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(objectUrl);
}

export function getApplication(id: string): Promise<Application> {
  return request<Application>(`/applications/${id}?includeRelations=true`);
}

/** Mirrors ApplicationEditHistoryEntryDto. `key` is "personalData.<field>", "essayAnswers.<field|essayId>", "participant.fullName" or "application.<column>". */
export type ApplicationEditHistoryEntry = {
  id: string;
  editedAt: string;
  reason: string | null;
  /** null when the editing user no longer resolves. */
  editor: { id: string; name: string; email: string } | null;
  changes: Array<{ key: string; old: unknown; new: unknown }>;
};

/** Admin submission edits, newest first, at most 100. 404 for program-scoped admins outside the application's program. */
export function getApplicationEditHistory(id: string): Promise<ApplicationEditHistoryEntry[]> {
  return request<ApplicationEditHistoryEntry[]>(`/applications/${id}/edit-history`);
}

export type AdminUpdateSubmissionPayload = {
  personalData?: Record<string, unknown>;
  essayAnswers?: Record<string, unknown>;
  participant?: {
    fullName?: string;
    nickName?: string;
    displayName?: string;
  };
  application?: {
    motivationLetter?: string;
    achievements?: string;
    experiences?: string;
    twibbonLink?: string;
  };
  reason: string;
};

export type AdminUpdateSubmissionResult = {
  success: boolean;
  applicationId: string;
  editHistoryId: string;
};

export interface PaymentMethodUsage {
  enabled_program_count: number;
  inheriting_program_count: number;
}

/**
 * How many programs would be affected by editing this shared method's master
 * instructions. `inheriting_program_count` is the blast radius: programs with
 * the method enabled and no instructions_override of their own.
 */
export function getPaymentMethodUsage(methodId: string): Promise<PaymentMethodUsage> {
  return request<{ data: PaymentMethodUsage }>(
    `/admin/payments/methods/${encodeURIComponent(methodId)}/usage`,
  ).then((r) => r.data);
}

export function adminUpdateSubmissionData(
  id: string,
  payload: AdminUpdateSubmissionPayload,
): Promise<AdminUpdateSubmissionResult> {
  return request<AdminUpdateSubmissionResult>(
    `/applications/${id}/submission-data`,
    {
      method: "PATCH",
      body: JSON.stringify(payload),
    },
  );
}

export function reviewApplication(
  id: string,
  input: {
    status: string;
    reviewerNote?: string;
    approvalMode?: "participant" | "ambassador";
  },
): Promise<Application> {
  return request<Application>(`/applications/${id}/review`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/**
 * Moves an application between fully_funded and self_funded. Admin-only in
 * practice: participants switch from their own portal. `overrideReason` is
 * required by the API when the registration fee is already paid or
 * processing, which is the usual case in the reviewer queue.
 */
export function switchApplicationCategory(
  applicationId: string,
  targetCategory: "fully_funded" | "self_funded",
  overrideReason?: string,
): Promise<Application> {
  return request<Application>(`/applications/${encodeURIComponent(applicationId)}/switch-category`, {
    method: "POST",
    body: JSON.stringify({ targetCategory, overrideReason }),
  });
}

export function submitApplication(applicationId: string, participantId: string): Promise<Application> {
  return request<Application>(`/applications/${encodeURIComponent(applicationId)}/submit`, {
    method: "POST",
    body: JSON.stringify({ participantId }),
  });
}

// ─── Agreement Letter Review Queue (Phase 2) ─────────────────────────────────

export type DocumentReviewStatus = "uploaded" | "approved" | "rejected" | "revision_requested";
export type DocumentReviewAction = "approve" | "reject" | "request_revision";

export interface DocumentReviewQueueItem {
  id: string;
  applicationId: string;
  documentName: string;
  submissionStatus: DocumentReviewStatus;
  submissionNote: string | null;
  signedCopyUrl: string | null;
  signedCopyUploadedAt: string | null;
  generatedAt: string;
  reviewedBy: string | null;
  reviewedByName: string | null;
  reviewedAt: string | null;
  participantName: string;
  participantEmail: string | null;
  programName: string;
}

export async function listDocumentReviewQueue(params: {
  programId: string;
  status?: DocumentReviewStatus;
  limit?: number;
  offset?: number;
}): Promise<{ items: DocumentReviewQueueItem[]; total: number }> {
  const q = new URLSearchParams();
  q.set("programId", params.programId);
  if (params.status) q.set("status", params.status);
  if (params.limit !== undefined) q.set("limit", String(params.limit));
  if (params.offset !== undefined) q.set("offset", String(params.offset));
  // The controller returns { items, total, limit, offset }, but the TransformInterceptor
  // rewrites that to { data: items, meta: { total, limit, offset } } on the wire, and
  // request() keeps only `data`, so reading `.items` off it always came back empty.
  const { data, meta } = await requestPaginated<DocumentReviewQueueItem>(
    `/applications/documents/review-queue?${q}`,
  );
  return { items: data, total: Number(meta?.total ?? data.length) };
}

export function reviewDocument(
  applicationId: string,
  documentId: string,
  action: DocumentReviewAction,
  note?: string,
): Promise<{ id: string; submissionStatus: DocumentReviewStatus }> {
  return request(`/applications/${encodeURIComponent(applicationId)}/documents/${encodeURIComponent(documentId)}/review`, {
    method: "POST",
    body: JSON.stringify({ action, note }),
  });
}

// ─── Program Announcements ────────────────────────────────────────────────────

export function listProgramAnnouncements(
  programId: string,
  params?: { page?: number; limit?: number; category?: string; targetAudience?: string },
): Promise<Paginated<ProgramAnnouncement>> {
  const q = new URLSearchParams();
  if (params?.page) q.set("page", String(params.page));
  if (params?.limit) q.set("limit", String(params.limit));
  if (params?.category) q.set("category", params.category);
  if (params?.targetAudience) q.set("targetAudience", params.targetAudience);
  return requestPaginated<ProgramAnnouncement>(
    `/programs/${programId}/announcements?${q}`,
  );
}

export function getProgramAnnouncement(id: string): Promise<ProgramAnnouncement> {
  return request<ProgramAnnouncement>(`/programs/announcements/${id}`);
}

export function createProgramAnnouncement(
  programId: string,
  input: {
    title: string;
    /** Omit to have the API generate one from the title. 409 if taken. */
    slug?: string;
    content: string;
    category?: string;
    targetAudience?: string;
    tags?: string[];
    sendEmail?: boolean;
    isPinned?: boolean;
    imageUrl?: string | null;
    publishDate?: string;
    isActive?: boolean;
  },
): Promise<ProgramAnnouncement> {
  return request<ProgramAnnouncement>(`/programs/${programId}/announcements`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateProgramAnnouncement(
  id: string,
  input: {
    title?: string;
    /** Only changes the slug when provided. A title edit never does. 409 if taken. */
    slug?: string;
    content?: string;
    category?: string | null;
    targetAudience?: string;
    tags?: string[];
    sendEmail?: boolean;
    isPinned?: boolean;
    imageUrl?: string | null;
    publishDate?: string;
    isActive?: boolean;
  },
): Promise<ProgramAnnouncement> {
  return request<ProgramAnnouncement>(`/programs/announcements/${id}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function deleteProgramAnnouncement(id: string): Promise<void> {
  return request<void>(`/programs/announcements/${id}`, { method: "DELETE" });
}

// ─── Program Partnership Enquiries ─────────────────────────────────────────────

export function listProgramPartnershipEnquiries(
  programId: string,
  params?: { page?: number; limit?: number; status?: string; type?: string; search?: string },
): Promise<Paginated<PartnershipEnquiry>> {
  const q = new URLSearchParams();
  if (params?.page) q.set("page", String(params.page));
  if (params?.limit) q.set("limit", String(params.limit));
  if (params?.status) q.set("status", params.status);
  if (params?.type) q.set("type", params.type);
  if (params?.search) q.set("search", params.search);
  return requestPaginated<PartnershipEnquiry>(
    `/admin/programs/${encodeURIComponent(programId)}/partnership-enquiries?${q}`,
  );
}

export function getProgramPartnershipEnquiry(
  programId: string,
  enquiryId: string,
): Promise<PartnershipEnquiryDetail> {
  return request<PartnershipEnquiryDetail>(
    `/admin/programs/${encodeURIComponent(programId)}/partnership-enquiries/${encodeURIComponent(enquiryId)}`,
  );
}

// Superseded by updateProgramPartnershipEnquiry (status + notes in one
// call), but kept because the API keeps the :id/status route live too —
// nothing else in the codebase still calls this one after the page rebuild.

export function updateProgramPartnershipEnquiry(
  programId: string,
  enquiryId: string,
  input: { status?: string; notes?: string | null },
): Promise<PartnershipEnquiryDetail> {
  return request<PartnershipEnquiryDetail>(
    `/admin/programs/${encodeURIComponent(programId)}/partnership-enquiries/${encodeURIComponent(enquiryId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(input),
    },
  );
}

export function deleteProgramPartnershipEnquiry(
  programId: string,
  enquiryId: string,
): Promise<{ success: boolean }> {
  return request<{ success: boolean }>(
    `/admin/programs/${encodeURIComponent(programId)}/partnership-enquiries/${encodeURIComponent(enquiryId)}`,
    { method: "DELETE" },
  );
}

// ─── Program Support Tickets ──────────────────────────────────────────────────

export function listProgramSupportTickets(
  programId: string,
  params?: {
    page?: number;
    limit?: number;
    status?: ProgramSupportTicketStatus;
    priority?: ProgramSupportTicketPriority;
    search?: string;
    sort?: ProgramSupportTicketSort;
    /** "me", "unassigned" or an admin UUID from listProgramSupportTicketAssignees. */
    assignee?: string;
  },
): Promise<Paginated<ProgramSupportTicketSummary>> {
  const q = new URLSearchParams();
  if (params?.page) q.set("page", String(params.page));
  if (params?.limit) q.set("limit", String(params.limit));
  if (params?.status) q.set("status", params.status);
  if (params?.priority) q.set("priority", params.priority);
  if (params?.search) q.set("search", params.search);
  if (params?.sort) q.set("sort", params.sort);
  if (params?.assignee) q.set("assignee", params.assignee);
  return requestPaginated<ProgramSupportTicketSummary>(
    `/admin/programs/${encodeURIComponent(programId)}/support-tickets?${q}`,
  );
}

export function getProgramSupportTicketCounts(
  programId: string,
  params?: { search?: string; priority?: ProgramSupportTicketPriority; assignee?: string },
): Promise<ProgramSupportTicketCounts> {
  const q = new URLSearchParams();
  if (params?.search) q.set("search", params.search);
  if (params?.priority) q.set("priority", params.priority);
  if (params?.assignee) q.set("assignee", params.assignee);
  return request<ProgramSupportTicketCounts>(
    `/admin/programs/${encodeURIComponent(programId)}/support-tickets/counts?${q}`,
  );
}

export function listProgramSupportTicketAssignees(
  programId: string,
): Promise<Array<{ id: string; name: string }>> {
  return request<Array<{ id: string; name: string }>>(
    `/admin/programs/${encodeURIComponent(programId)}/support-tickets/assignees`,
  );
}

export function getProgramSupportTicket(
  programId: string,
  ticketId: string,
): Promise<ProgramSupportTicketDetail> {
  return request<ProgramSupportTicketDetail>(
    `/admin/programs/${encodeURIComponent(programId)}/support-tickets/${encodeURIComponent(ticketId)}`,
  );
}

export function replyProgramSupportTicket(
  programId: string,
  ticketId: string,
  input: {
    message: string;
    attachments?: ProgramSupportTicketAttachment[];
    isInternalNote?: boolean;
  },
): Promise<{ success: boolean }> {
  return request<{ success: boolean }>(
    `/admin/programs/${encodeURIComponent(programId)}/support-tickets/${encodeURIComponent(ticketId)}/messages`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function updateProgramSupportTicket(
  programId: string,
  ticketId: string,
  input: {
    status?: ProgramSupportTicketStatus;
    priority?: ProgramSupportTicketPriority;
    assignedTo?: string | null;
    pinned?: boolean;
    resolution?: string | null;
    closedReason?: string | null;
  },
): Promise<{
  id: string;
  ticketNumber: string;
  status: ProgramSupportTicketStatus;
  priority: ProgramSupportTicketPriority;
  resolution: string | null;
  closedReason: string | null;
  assignedTo: string | null;
  updatedAt: string;
  resolvedAt: string | null;
  closedAt: string | null;
}> {
  return request(
    `/admin/programs/${encodeURIComponent(programId)}/support-tickets/${encodeURIComponent(ticketId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(input),
    },
  );
}

export function deleteProgramSupportTicket(
  programId: string,
  ticketId: string,
): Promise<{ success: boolean }> {
  return request<{ success: boolean }>(
    `/admin/programs/${encodeURIComponent(programId)}/support-tickets/${encodeURIComponent(ticketId)}`,
    { method: "DELETE" },
  );
}

// ─── System Announcements ─────────────────────────────────────────────────────

export type SystemAnnouncement = {
  id: string;
  title: string;
  content: string;
  summary: string | null;
  targetAudience: string;
  brandId: string | null;
  programId: string | null;
  priority: string;
  type: string;
  isPublished: boolean;
  publishedAt: string | null;
  isDismissible: boolean;
  showBanner: boolean;
  actionUrl: string | null;
  actionLabel: string | null;
  startDate: string | null;
  endDate: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export function getSystemAnnouncementAdmin(id: string): Promise<SystemAnnouncement> {
  return request<SystemAnnouncement>(`/system/announcements/admin/${id}`);
}

export function listSystemAnnouncements(params?: {
  page?: number;
  limit?: number;
  brandId?: string;
}): Promise<Paginated<SystemAnnouncement>> {
  const q = new URLSearchParams();
  if (params?.page) q.set("page", String(params.page));
  if (params?.limit) q.set("limit", String(params.limit));
  if (params?.brandId) q.set("brandId", params.brandId);
  return requestPaginated<SystemAnnouncement>(
    `/system/announcements/admin/all?${q}`,
  );
}

export function createSystemAnnouncement(input: {
  title: string;
  content: string;
  summary?: string;
  targetAudience?: string;
  brandId?: string;
  programId?: string;
  priority?: string;
  type?: string;
  isPublished?: boolean;
  isDismissible?: boolean;
  showBanner?: boolean;
  actionUrl?: string;
  actionLabel?: string;
  startDate?: string;
  endDate?: string;
  metadata?: Record<string, unknown>;
}): Promise<SystemAnnouncement> {
  return request<SystemAnnouncement>("/system/announcements/admin", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateSystemAnnouncement(
  id: string,
  input: Partial<Parameters<typeof createSystemAnnouncement>[0]>,
): Promise<SystemAnnouncement> {
  return request<SystemAnnouncement>(`/system/announcements/admin/${id}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deleteSystemAnnouncement(id: string): Promise<void> {
  return request<void>(`/system/announcements/admin/${id}`, {
    method: "DELETE",
  });
}

export function publishSystemAnnouncement(
  id: string,
  publish: boolean,
): Promise<SystemAnnouncement> {
  return request<SystemAnnouncement>(
    `/system/announcements/admin/${id}/publish?publish=${publish}`,
    { method: "POST" },
  );
}

// ─── Media Library ────────────────────────────────────────────────────────────

export type MediaFile = {
  id: string;
  original_filename: string;
  filename: string;
  content_type: string;
  size: number;
  bucket: string;
  storage_path: string;
  program_id: string | null;
  asset_type: string | null;
  url: string | null;
  download_url: string | null;
  uploaded_at: string;
  updated_at: string | null;
  title: string | null;
  alt_text: string | null;
  width: number | null;
  height: number | null;
  status: string;
};

export type PaginatedMedia = {
  files: MediaFile[];
  total: number;
  page: number;
  limit: number;
  total_pages: number;
};

export function listProgramMedia(params: {
  programId: string;
  brandId: string;
  assetType?: string;
  bucket?: string;
  page?: number;
  limit?: number;
}): Promise<PaginatedMedia> {
  const qs = new URLSearchParams({
    brand_id: params.brandId,
    ...(params.assetType && { asset_type: params.assetType }),
    ...(params.bucket && { bucket: params.bucket }),
    page: String(params.page ?? 1),
    limit: String(params.limit ?? 50),
  });
  return request<PaginatedMedia>(
    `/admin/programs/${params.programId}/media?${qs.toString()}`,
  );
}

export function deleteProgramMediaFile(params: {
  programId: string;
  fileId: string;
  brandId: string;
}): Promise<void> {
  return request<void>(
    `/admin/programs/${params.programId}/media/${params.fileId}?brand_id=${params.brandId}`,
    { method: "DELETE" },
  );
}

export function uploadProgramMediaFile(params: {
  programId: string;
  brandId: string;
  userId: string;
  file: File;
  assetType?: string;
  bucket?: string;
}): Promise<{ file: MediaFile; url: string | null; path: string }> {
  const formData = new FormData();
  formData.append("file", params.file);
  formData.append("brand_id", params.brandId);
  formData.append("user_id", params.userId);
  if (params.assetType) formData.append("asset_type", params.assetType);
  if (params.bucket) formData.append("bucket", params.bucket ?? "gallery");

  return request<{ file: MediaFile; url: string | null; path: string }>(
    `/admin/programs/${params.programId}/media`,
    { method: "POST", body: formData },
  );
}

// ─── Presigned-URL upload flow ────────────────────────────────────────────────
// Replaces the multipart path above with direct-to-Spaces uploads. The API
// never sees file bytes — the client PUTs to a signed URL and then flips the
// reserved File row from PROCESSING to READY.
//
// Use `uploadFileViaPresignedUrl` as the one-shot entry point for most callers.
// The split helpers are exposed for tests and advanced UIs that need to own
// the steps (e.g. parallel batch uploads that share one "ready" round-trip).

export type UploadContext = {
  userId: string;
  brandId: string;
  bucket?: string;
  programId?: string;
  participantId?: string;
  assetType?: string;
  title?: string;
  altText?: string;
};

export type CreateUploadUrlResponse = {
  file_id: string;
  upload_url: string;
  storage_path: string;
  bucket: string;
  public_url: string | null;
  expires_in_seconds: number;
};

export type UploadProgress = {
  loaded: number;
  total: number;
  percent: number;
  speedBps: number;
  etaSecs: number;
};

export type UploadResult = {
  fileId: string;
  publicUrl: string | null;
  storagePath: string;
  bucket: string;
};

// The MIME allowlist and size caps live in `lib/upload-validation` so every
// upload surface — presigned or multipart — advertises and enforces the same
// rules the file service does. Re-exported here because callers already reach
// for the upload helpers through this module.
export { isSupportedUploadMime } from "@/lib/upload-validation";

/**
 * Compress an image file client-side using an offscreen Canvas before upload.
 *
 * Strategy:
 *  - GIF → returned as-is (re-encoding breaks animation)
 *  - Images already ≤ COMPRESS_THRESHOLD_BYTES → returned as-is
 *  - All other images:
 *      1. Resize longest edge to ≤ MAX_DIMENSION
 *      2. Re-encode as WebP at QUALITY (alpha-safe, best compression ratio)
 *      3. If the result is somehow *larger* than the original, return the original
 *
 * Documents (PDF/Word/Excel) are never touched — pass them in as-is.
 */
export async function compressImageFile(
  file: File,
  {
    maxDimension = 2400,
    quality = 0.85,
    thresholdBytes = 1 * 1024 * 1024, // compress any image > 1 MB
  }: { maxDimension?: number; quality?: number; thresholdBytes?: number } = {},
): Promise<File> {
  // Non-images and GIFs pass through unchanged
  if (!file.type.startsWith("image/") || file.type === "image/gif") return file;
  // Already small enough
  if (file.size <= thresholdBytes) return file;

  return new Promise((resolve) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    img.onload = () => {
      URL.revokeObjectURL(objectUrl);

      const { naturalWidth: w, naturalHeight: h } = img;
      const scale = Math.min(1, maxDimension / Math.max(w, h));
      const newW = Math.round(w * scale);
      const newH = Math.round(h * scale);

      const canvas = document.createElement("canvas");
      canvas.width = newW;
      canvas.height = newH;
      const ctx = canvas.getContext("2d");
      if (!ctx) { resolve(file); return; }

      ctx.drawImage(img, 0, 0, newW, newH);

      canvas.toBlob(
        (blob) => {
          if (!blob || blob.size >= file.size) { resolve(file); return; }
          // Rename to .webp so the MIME is consistent
          const baseName = file.name.replace(/\.[^.]+$/, "");
          resolve(new File([blob], `${baseName}.webp`, { type: "image/webp", lastModified: Date.now() }));
        },
        "image/webp",
        quality,
      );
    };

    img.onerror = () => { URL.revokeObjectURL(objectUrl); resolve(file); };
    img.src = objectUrl;
  });
}

/**
 * Ask the gateway for a presigned PUT URL and reserve a File row in PROCESSING.
 * The server validates MIME + size before issuing the URL, so a 400/413 here
 * means the file is rejected up-front (no bytes wasted).
 */
export function requestUploadUrl(
  file: File,
  ctx: UploadContext,
): Promise<CreateUploadUrlResponse> {
  return request<CreateUploadUrlResponse>("/files/upload-url", {
    method: "POST",
    body: JSON.stringify({
      filename: file.name,
      content_type: file.type || "application/octet-stream",
      size: file.size,
      user_id: ctx.userId,
      brand_id: ctx.brandId,
      bucket: ctx.bucket ?? "documents",
      program_id: ctx.programId,
      participant_id: ctx.participantId,
      asset_type: ctx.assetType,
      title: ctx.title,
      alt_text: ctx.altText,
    }),
  });
}

/**
 * PUT the file bytes straight to object storage. Does NOT use the shared
 * `request()` helper because (a) we must not send the JWT Authorization header
 * to Spaces — the presigned URL is the auth, and (b) fetch can't observe
 * upload progress, so we need XHR.
 */
export function putFileToStorage(
  file: File,
  uploadUrl: string,
  onProgress?: (progress: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", uploadUrl);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");

    // Smooth out the raw progress ticks so ETA doesn't jitter on every packet.
    let lastTs = Date.now();
    let lastLoaded = 0;
    let speedBps = 0;

    xhr.upload.onprogress = (e) => {
      if (!onProgress || !e.lengthComputable) return;
      const now = Date.now();
      const dt = Math.max(1, now - lastTs) / 1000;
      const dLoaded = e.loaded - lastLoaded;
      speedBps = speedBps === 0 ? dLoaded / dt : speedBps * 0.7 + (dLoaded / dt) * 0.3;
      lastTs = now;
      lastLoaded = e.loaded;
      const remaining = e.total - e.loaded;
      onProgress({
        loaded: e.loaded,
        total: e.total,
        percent: e.total === 0 ? 0 : (e.loaded / e.total) * 100,
        speedBps,
        etaSecs: speedBps > 0 ? remaining / speedBps : 0,
      });
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`Storage upload failed: ${xhr.status} ${xhr.responseText}`));
    };
    xhr.onerror = () => reject(new Error("Storage upload network error"));
    xhr.onabort = () => reject(new DOMException("Upload aborted", "AbortError"));

    if (signal) {
      if (signal.aborted) {
        xhr.abort();
        return;
      }
      signal.addEventListener("abort", () => xhr.abort(), { once: true });
    }

    xhr.send(file);
  });
}

/**
 * Transition a File row from PROCESSING to READY. Idempotent — safe to retry.
 */
export function markFileReady(
  fileId: string,
  brandId: string,
  actualSize?: number,
): Promise<MediaFile> {
  const qs = new URLSearchParams({ brand_id: brandId });
  if (actualSize !== undefined) qs.set("actual_size", String(actualSize));
  return request<MediaFile>(`/files/${fileId}/ready?${qs.toString()}`, {
    method: "PATCH",
  });
}

/**
 * One-shot upload that handles all three steps. Throws on any failure;
 * orphaned PROCESSING rows can be cleaned up by a background job or left to
 * the DB's TTL policy (neither exists yet — flagged as a follow-up).
 */
export async function uploadFileViaPresignedUrl(
  file: File,
  ctx: UploadContext,
  onProgress?: (progress: UploadProgress) => void,
  signal?: AbortSignal,
): Promise<UploadResult> {
  // Compress images client-side first so the declared size & bytes are already reduced
  // before we hit the server's size validation.
  const processedFile = await compressImageFile(file);

  // Pre-flight on the file we are actually about to send: for images that is
  // the compressed one, so the size quoted back to the admin is the size the
  // server would have judged. Anything the server would reject is explained
  // here instead of coming back as an opaque 400/413.
  const rejection = validateUploadFile(processedFile);
  if (rejection) throw new Error(rejection);

  const url = await requestUploadUrl(processedFile, ctx);
  await putFileToStorage(processedFile, url.upload_url, onProgress, signal);
  await markFileReady(url.file_id, ctx.brandId, processedFile.size);
  return {
    fileId: url.file_id,
    publicUrl: url.public_url,
    storagePath: url.storage_path,
    bucket: url.bucket,
  };
}

export function uploadProgramAnnouncementAsset(input: {
  programId: string;
  brandId: string;
  userId: string;
  file: File;
  kind: "image" | "attachment";
  title?: string;
  altText?: string;
}): Promise<UploadResult> {
  return uploadFileViaPresignedUrl(input.file, {
    userId: input.userId,
    brandId: input.brandId,
    programId: input.programId,
    bucket: "documents",
    assetType:
      input.kind === "image"
        ? "announcement-image"
        : "announcement-attachment",
    title: input.title,
    altText: input.altText,
  });
}

/**
 * Image embedded in payment-method instructions (e.g. a QR code). Returns the
 * permanent public URL (unsigned, built from the CDN endpoint) because the
 * HTML that embeds it is stored indefinitely.
 */
export async function uploadPaymentMethodInstructionImage(input: {
  programId: string;
  brandId: string;
  userId: string;
  file: File;
}): Promise<string> {
  if (!input.programId || !input.brandId || !input.userId) {
    throw new Error("Missing program upload context. Refresh the page and try again.");
  }
  const upload = await uploadFileViaPresignedUrl(input.file, {
    userId: input.userId,
    brandId: input.brandId,
    programId: input.programId,
    bucket: "payment_methods",
    assetType: "payment-method-instruction-image",
    title: input.file.name,
  });
  if (!upload.publicUrl) {
    throw new Error("Upload succeeded but no public URL was returned.");
  }
  return upload.publicUrl;
}

// ─── Program Resources (Guidelines) ──────────────────────────────────────────

export type ProgramResource = {
  id: string;
  programId: string;
  title: string;
  description?: string;
  sourceType: "upload" | "link";
  fileUrl: string | null;
  linkUrl: string | null;
  fileSize?: number | null;
  fileType?: string | null;
  type: string;
  isPublic: boolean;
  order: number;
  downloads: number;
  isActive: boolean;
};

function normalizeProgramResource(raw: unknown): ProgramResource {
  const source = asRecord(raw);
  return {
    id: asString(source.id),
    programId: asString(source.programId ?? source.program_id),
    title: asString(source.title),
    description: typeof source.description === "string" ? source.description : undefined,
    sourceType:
      source.sourceType === "link" || source.source_type === "link" ? "link" : "upload",
    fileUrl: typeof source.fileUrl === "string" ? source.fileUrl :
      typeof source.file_url === "string" ? source.file_url : null,
    linkUrl: typeof source.linkUrl === "string" ? source.linkUrl :
      typeof source.link_url === "string" ? source.link_url : null,
    fileSize: typeof source.fileSize === "number" ? source.fileSize :
      typeof source.file_size === "number" ? source.file_size : null,
    fileType: typeof source.fileType === "string" ? source.fileType :
      typeof source.file_type === "string" ? source.file_type : null,
    type: asString(source.type, "guide"),
    isPublic: asBoolean(source.isPublic ?? source.is_public, true),
    order: asNumber(source.order),
    downloads: asNumber(source.downloads),
    isActive: asBoolean(source.isActive ?? source.is_active, true),
  };
}

export function listProgramResources(programId: string): Promise<ProgramResource[]> {
  return request<unknown[]>(`/programs/${programId}/resources`).then((items) =>
    Array.isArray(items) ? items.map((item) => normalizeProgramResource(item)) : [],
  );
}

export type CreateProgramResourceInput = {
  title: string;
  description?: string;
  type: string;
  isPublic?: boolean;
  order?: number;
  userId: string;
  brandId: string;
} & (
  | { sourceType?: "upload"; file: File; linkUrl?: never }
  | { sourceType: "link"; linkUrl: string; file?: never }
);

export async function createProgramResource(
  programId: string,
  input: CreateProgramResourceInput,
): Promise<ProgramResource> {
  if (input.sourceType === "link") {
    return request<unknown>(`/programs/${programId}/resources`, {
      method: "POST",
      body: JSON.stringify({
        programId,
        title: input.title,
        description: input.description,
        sourceType: "link",
        linkUrl: input.linkUrl,
        type: input.type,
        isPublic: input.isPublic ?? true,
        order: input.order ?? 0,
      }),
    }).then((raw) => normalizeProgramResource(raw));
  }

  const upload = await uploadFileViaPresignedUrl(input.file, {
    userId: input.userId,
    brandId: input.brandId,
    bucket: "resources",
    programId,
    assetType: "resource",
  });
  if (!upload.publicUrl) {
    throw new Error("Upload succeeded but no public URL was returned.");
  }
  return request<unknown>(`/programs/${programId}/resources`, {
    method: "POST",
    body: JSON.stringify({
      programId,
      title: input.title,
      description: input.description,
      sourceType: "upload",
      fileUrl: upload.publicUrl,
      fileSize: input.file.size,
      fileType: input.file.type,
      type: input.type,
      isPublic: input.isPublic ?? true,
      order: input.order ?? 0,
    }),
  }).then((raw) => normalizeProgramResource(raw));
}

export type UpdateProgramResourceInput = {
  title?: string;
  description?: string;
  type?: string;
  isPublic?: boolean;
  order?: number;
  isActive?: boolean;
  userId?: string;
  brandId?: string;
} & (
  | { sourceType?: "upload"; file?: File; linkUrl?: never }
  | { sourceType: "link"; linkUrl: string; file?: never }
);

export async function updateProgramResource(
  id: string,
  input: UpdateProgramResourceInput,
): Promise<ProgramResource> {
  if (input.sourceType === "link") {
    const { file: _f, userId: _u, brandId: _b, sourceType, linkUrl, ...rest } = input as {
      sourceType: "link";
      linkUrl: string;
      file?: File;
      userId?: string;
      brandId?: string;
      title?: string;
      description?: string;
      type?: string;
      isPublic?: boolean;
      order?: number;
      isActive?: boolean;
    };
    void _f; void _u; void _b;
    return request<unknown>(`/programs/resources/${id}`, {
      method: "PUT",
      body: JSON.stringify({ ...rest, sourceType, linkUrl }),
    }).then((raw) => normalizeProgramResource(raw));
  }

  let fileUrl: string | undefined;
  let fileSize: number | undefined;
  let fileType: string | undefined;
  if (input.file) {
    if (!input.userId || !input.brandId) {
      throw new Error("userId and brandId required when uploading a new file.");
    }
    const upload = await uploadFileViaPresignedUrl(input.file, {
      userId: input.userId,
      brandId: input.brandId,
      bucket: "resources",
      assetType: "resource",
    });
    if (!upload.publicUrl) {
      throw new Error("Upload succeeded but no public URL was returned.");
    }
    fileUrl = upload.publicUrl;
    fileSize = input.file.size;
    fileType = input.file.type;
  }
  const { file: _file, userId: _userId, brandId: _brandId, sourceType: _st, ...rest } = input as {
    file?: File;
    userId?: string;
    brandId?: string;
    sourceType?: "upload";
    title?: string;
    description?: string;
    type?: string;
    isPublic?: boolean;
    order?: number;
    isActive?: boolean;
  };
  void _file; void _userId; void _brandId; void _st;
  return request<unknown>(`/programs/resources/${id}`, {
    method: "PUT",
    body: JSON.stringify({
      ...rest,
      sourceType: "upload",
      ...(fileUrl ? { fileUrl, fileSize, fileType } : {}),
    }),
  }).then((raw) => normalizeProgramResource(raw));
}

export function deleteProgramResource(id: string): Promise<void> {
  return request<void>(`/programs/resources/${id}`, { method: "DELETE" });
}

// ─── Document Templates ───────────────────────────────────────────────────────

export type DocumentTemplatePlaceholder = {
  key: string;
  label: string;
  source: string;
};

export type DocumentTemplateLayoutConfig = {
  // File-based templates
  fileSize?: number;
  fileType?: string;
  // LOA templates
  pageSize?: string;
  margins?: { top: number; right: number; bottom: number; left: number };
  headerHtml?: string;
  footerHtml?: string;
  logoUrl?: string;
  signatureUrl?: string;
  // Brand-scoped Signature record (preferred over legacy signatureUrl above when set)
  signatureId?: string;
  // Stamp image, rendered above the signature in the generated PDF
  stampUrl?: string;
  // Structured letterhead metadata read directly by the renderer.
  // Program name and batch render automatically server-side — not typed here.
  header?: {
    tagline?: string;
    website?: string;
    email?: string;
    phone?: string;
  };
  // Page-footer disclaimer — a running CSS Paged Media @bottom-center footer
  // on every page (see services/file pdf_generator.py _build_page_footer_css),
  // NOT the Tiptap footerHtml sign-off block above.
  footerNote?: string;
  // Appends a "{Program} • Generated on {date}" line to the disclaimer above.
  showGeneratedDate?: boolean;
};

export type DocumentTemplate = {
  id: string;
  programId: string;
  name: string;
  type: string; // 'agreement_letter' | 'complementary_document' | 'letter_of_acceptance' | 'letter_of_invitation'
  description?: string;
  templateUrl?: string;
  sourceType: "upload" | "link";
  linkUrl?: string | null;
  htmlContent?: string;
  placeholders?: DocumentTemplatePlaceholder[];
  layoutConfig?: DocumentTemplateLayoutConfig;
  audienceType: string;
  audienceConfig: Record<string, unknown>;
  order: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
};

/**
 * Subset of ProgramPricingTierResponseDto needed to label a tier in a picker.
 * The full DTO carries benefits/validityPeriods/requirements that no selector needs.
 */
export type ProgramPricingTierOption = {
  id: string;
  name: string;
  usdPrice?: number;
  idrPrice?: number;
  feeType?: string;
};

export function listProgramPricingTiers(
  programId: string,
): Promise<ProgramPricingTierOption[]> {
  return request<ProgramPricingTierOption[]>(`/programs/${programId}/pricing-tiers`);
}

export function listDocumentTemplates(
  programId: string,
  type?: string,
): Promise<DocumentTemplate[]> {
  const qs = type ? `?type=${encodeURIComponent(type)}` : '';
  return request<DocumentTemplate[]>(`/programs/${programId}/document-templates${qs}`);
}

export async function createDocumentTemplate(
  programId: string,
  input: {
    name: string;
    type: string;
    description?: string;
    audienceType?: string;
    audienceConfig?: Record<string, unknown>;
    order?: number;
    // File-based templates
    sourceType?: "upload" | "link";
    file?: File;
    linkUrl?: string;
    userId?: string;
    brandId?: string;
    // LOA templates
    htmlContent?: string;
    placeholders?: DocumentTemplatePlaceholder[];
    layoutConfig?: DocumentTemplateLayoutConfig;
  },
): Promise<DocumentTemplate> {
  const sourceType = input.sourceType ?? "upload";

  if (sourceType === "link") {
    return request<DocumentTemplate>(`/programs/${programId}/document-templates`, {
      method: 'POST',
      body: JSON.stringify({
        programId,
        name: input.name,
        type: input.type,
        description: input.description,
        sourceType: "link",
        linkUrl: input.linkUrl,
        ...(input.htmlContent !== undefined ? { htmlContent: input.htmlContent } : {}),
        ...(input.placeholders !== undefined ? { placeholders: input.placeholders } : {}),
        ...(input.layoutConfig !== undefined ? { layoutConfig: input.layoutConfig } : {}),
        audienceType: input.audienceType ?? 'submitted_and_paid',
        audienceConfig: input.audienceConfig ?? {},
        order: input.order ?? 0,
      }),
    });
  }

  let templateUrl: string | undefined;
  let fileSize: number | undefined;
  let fileType: string | undefined;

  if (input.file) {
    if (!input.userId || !input.brandId) throw new Error('userId and brandId required when uploading a file.');
    const upload = await uploadFileViaPresignedUrl(input.file, {
      userId: input.userId,
      brandId: input.brandId,
      bucket: 'documents',
      programId,
      assetType: 'document-template',
    });
    if (!upload.publicUrl) throw new Error('Upload succeeded but no public URL was returned.');
    templateUrl = upload.publicUrl;
    fileSize = input.file.size;
    fileType = input.file.type;
  }

  return request<DocumentTemplate>(`/programs/${programId}/document-templates`, {
    method: 'POST',
    body: JSON.stringify({
      programId,
      name: input.name,
      type: input.type,
      description: input.description,
      sourceType: "upload",
      ...(templateUrl ? { templateUrl, fileSize, fileType } : {}),
      ...(input.htmlContent !== undefined ? { htmlContent: input.htmlContent } : {}),
      ...(input.placeholders !== undefined ? { placeholders: input.placeholders } : {}),
      ...(input.layoutConfig !== undefined ? { layoutConfig: input.layoutConfig } : {}),
      audienceType: input.audienceType ?? 'submitted_and_paid',
      audienceConfig: input.audienceConfig ?? {},
      order: input.order ?? 0,
    }),
  });
}

export async function updateDocumentTemplate(
  id: string,
  input: {
    name?: string;
    type?: string;
    description?: string;
    audienceType?: string;
    audienceConfig?: Record<string, unknown>;
    order?: number;
    isActive?: boolean;
    // File-based templates
    sourceType?: "upload" | "link";
    file?: File;
    linkUrl?: string;
    userId?: string;
    brandId?: string;
    // LOA templates
    htmlContent?: string;
    placeholders?: DocumentTemplatePlaceholder[];
    layoutConfig?: DocumentTemplateLayoutConfig;
  },
): Promise<DocumentTemplate> {
  if (input.sourceType === "link") {
    const { file: _f, userId: _u, brandId: _b, ...rest } = input;
    void _f; void _u; void _b;
    return request<DocumentTemplate>(`/programs/document-templates/${id}`, {
      method: 'PUT',
      body: JSON.stringify({ ...rest, sourceType: "link" }),
    });
  }

  let templateUrl: string | undefined;
  let fileSize: number | undefined;
  let fileType: string | undefined;

  if (input.file) {
    if (!input.userId || !input.brandId) {
      throw new Error('userId and brandId required when uploading a new file.');
    }
    const upload = await uploadFileViaPresignedUrl(input.file, {
      userId: input.userId,
      brandId: input.brandId,
      bucket: 'documents',
      assetType: 'document-template',
    });
    if (!upload.publicUrl) throw new Error('Upload succeeded but no public URL was returned.');
    templateUrl = upload.publicUrl;
    fileSize = input.file.size;
    fileType = input.file.type;
  }

  const { file: _f, userId: _u, brandId: _b, linkUrl: _l, ...rest } = input;
  void _f; void _u; void _b; void _l;

  return request<DocumentTemplate>(`/programs/document-templates/${id}`, {
    method: 'PUT',
    body: JSON.stringify({
      ...rest,
      sourceType: "upload",
      ...(templateUrl ? { templateUrl, fileSize, fileType } : {}),
    }),
  });
}


export function deleteDocumentTemplate(id: string): Promise<void> {
  return request<void>(`/programs/document-templates/${id}`, { method: 'DELETE' });
}

export interface PreviewLoaResult {
  blob: Blob;
  participantName: string;
  isSample: boolean;
  // The application actually resolved and rendered - null when isSample
  // (there was no application to resolve to). Callers should pin this into
  // any "which participant to preview as" state instead of re-sending no
  // applicationId, which would let the backend auto-pick again and
  // potentially land on a different participant than this response.
  applicationId: string | null;
}

/**
 * Render an Invitation Letter (draft or saved) through the real PDF
 * generator (WeasyPrint, same code path as the participant download), for a
 * real participant when one is available, and return it as a PDF Blob for
 * inline preview alongside who it was rendered as.
 *
 * Uses a plain fetch (not requestBlob) because it needs to read the
 * X-Preview-Participant-Name / X-Preview-Is-Sample / X-Preview-Application-Id
 * response headers alongside the blob body - requestBlob discards headers.
 */
export async function previewDocumentTemplate(
  programId: string,
  input: {
    htmlContent: string;
    placeholders?: DocumentTemplatePlaceholder[];
    layoutConfig?: DocumentTemplateLayoutConfig;
    applicationId?: string;
    source?: "draft" | "saved";
  },
): Promise<PreviewLoaResult> {
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${getAccessToken()}`);
  headers.set("Content-Type", "application/json");

  const res = await fetch(buildApiUrl(`/programs/${programId}/document-templates/preview`), {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  });

  if (res.status === 401) {
    redirectToLogin("session_expired");
    throw new Error("Session expired. Redirecting to login...");
  }
  if (!res.ok) throw new Error(await readErrorMessage(res));

  const participantNameHeader = res.headers.get("X-Preview-Participant-Name");
  const isSampleHeader = res.headers.get("X-Preview-Is-Sample");
  const applicationIdHeader = res.headers.get("X-Preview-Application-Id");
  const blob = await res.blob();

  return {
    blob,
    participantName: participantNameHeader ? decodeURIComponent(participantNameHeader) : "",
    isSample: isSampleHeader === "true",
    applicationId: applicationIdHeader ? applicationIdHeader : null,
  };
}

// ─── Signatures ───────────────────────────────────────────────────────────────

/**
 * A reusable signature image, scoped to a brand, selectable in LOA templates
 * via layoutConfig.signatureId. Mirrors the Signature Prisma model (services/api).
 */
export type Signature = {
  id: string;
  brandId: string;
  name: string;
  title: string | null;
  imageUrl: string;
  sortOrder: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
};

export function listSignatures(brandId: string): Promise<Signature[]> {
  return request<Signature[]>(`/admin/signatures?brandId=${encodeURIComponent(brandId)}`);
}

export function createSignature(input: {
  brandId: string;
  name: string;
  title?: string;
  imageUrl: string;
  sortOrder?: number;
}): Promise<Signature> {
  return request<Signature>(`/admin/signatures`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateSignature(
  id: string,
  patch: Partial<{
    name: string;
    title: string;
    imageUrl: string;
    sortOrder: number;
    isActive: boolean;
  }>,
): Promise<Signature> {
  return request<Signature>(`/admin/signatures/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteSignature(id: string): Promise<void> {
  return request<void>(`/admin/signatures/${id}`, { method: 'DELETE' });
}

// ─── LOA Release Batches ──────────────────────────────────────────────────────

/**
 * A release batch that gates which participants can download their LOA.
 * Mirrors the shape returned by GetLoaBatchesHandler (services/api).
 * Dates come as ISO strings over the wire (JSON serialisation of Date).
 */
export type LoaBatch = {
  id: string;
  programId: string;
  name: string;
  /** ISO datetime string — start of the payment date window */
  paymentFrom: string;
  /** ISO datetime string — end of the payment date window */
  paymentTo: string;
  /** ISO datetime string if released, null if still draft */
  releasedAt: string | null;
  /** Number of participants who paid within this batch's window */
  eligibleCount: number;
  /** Number of participants who have downloaded at least once in this batch */
  downloadedCount: number;
  createdAt: string;
};

export type CreateLoaBatchInput = {
  name: string;
  /** ISO datetime string */
  paymentFrom: string;
  /** ISO datetime string */
  paymentTo: string;
};

export type UpdateLoaBatchInput = {
  name?: string;
  /** ISO datetime string */
  paymentFrom?: string;
  /** ISO datetime string */
  paymentTo?: string;
};

/**
 * A single row in the LOA downloads tracking table.
 * Mirrors the shape returned by GetLoaDownloadsHandler (services/api).
 */
export type LoaDownloadRow = {
  participantName: string;
  email: string;
  /** Null if the participant has never been assigned to a batch */
  batchName: string | null;
  documentNumber: string;
  /** ISO datetime string of the first download, null if never downloaded */
  firstDownloadedAt: string | null;
  downloadCount: number;
};

export function getLoaBatches(programId: string): Promise<LoaBatch[]> {
  return request<LoaBatch[]>(`/programs/${programId}/loa-batches`);
}

export function createLoaBatch(
  programId: string,
  data: CreateLoaBatchInput,
): Promise<LoaBatch> {
  return request<LoaBatch>(`/programs/${programId}/loa-batches`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export function updateLoaBatch(
  programId: string,
  id: string,
  data: UpdateLoaBatchInput,
): Promise<LoaBatch> {
  return request<LoaBatch>(`/programs/${programId}/loa-batches/${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export function releaseLoaBatch(programId: string, id: string): Promise<LoaBatch> {
  return request<LoaBatch>(`/programs/${programId}/loa-batches/${id}/release`, {
    method: 'POST',
  });
}

export function unreleaseLoaBatch(programId: string, id: string): Promise<LoaBatch> {
  return request<LoaBatch>(`/programs/${programId}/loa-batches/${id}/unrelease`, {
    method: 'POST',
  });
}

export function deleteLoaBatch(programId: string, id: string): Promise<void> {
  return request<void>(`/programs/${programId}/loa-batches/${id}`, {
    method: 'DELETE',
  });
}

export function getLoaDownloads(programId: string): Promise<LoaDownloadRow[]> {
  return request<LoaDownloadRow[]>(`/programs/${programId}/loa-downloads`);
}

// ─── Program Invoices ────────────────────────────────────────────────────────

export type InvoiceStatus = "unpaid" | "paid" | "processing" | "failed" | "cancelled" | "refunded";

export type InvoiceListItem = {
  id: string;
  applicationId: string;
  amount: number;
  currency: string;
  status: InvoiceStatus;
  paymentMethod: string | null;
  paidAt: string | null;
  externalTransactionId: string | null;
  externalIntentId: string | null;
  pricingTier: {
    id: string;
    name: string;
    feeType: string;
    // Dual-pricing fields. Either may be null on legacy tiers that haven't
    // been backfilled yet, so always treat them as optional in UI.
    usdPrice: number | null;
    idrPrice: number | null;
  };
  application: {
    status: string;
    applicationCategory: string | null;
    ticketStatus: string | null;
  };
  participant: {
    id: string;
    fullName: string;
    userId: string;
    email: string | null;
    nationality: string | null;
    originCountry: string | null;
    ambassador: {
      isActive: boolean;
      isSameProgram: boolean;
    } | null;
  };
  // Verifier audit trail — populated when an admin approves, rejects, or
  // manually overrides the invoice. Null on auto-progressed invoices.
  verifiedBy: string | null;
  verifiedAt: string | null;
  rejectionReason: string | null;
  followUpStatus:
    | "participant_cancelled"
    | "payment_cancelled_issue"
    | "payment_failed"
    | "manual_proof_rejected"
    | "payment_processing_stuck"
    | null;
  createdAt: string;
  updatedAt: string;
};

export type InvoiceDetail = InvoiceListItem & {
  transaction: Record<string, unknown> | null;
  transactions: Array<Record<string, unknown>>;
};

export type InvoiceSummary = Record<InvoiceStatus, { count: number; amount: number }>;

export type InvoiceMetrics = {
  totalInvoices: number;
  totalAmount: number;
  paidAmount: number;
  outstandingAmount: number;
  collectionRate: number;
  averagePaidAmount: number;
};

export type InvoiceFilterOptions = {
  tiers: Array<{ id: string; name: string; feeType: string }>;
  paymentMethods: Array<{ value: string; label?: string; count: number }>;
  currencies: Array<{ value: string; count: number }>;
  applicationStatuses: Array<{ value: string; count: number }>;
  invoiceStatuses: Array<{ value: string; count: number }>;
  followUpStatuses: Array<{ value: string; count: number }>;
  feeTypes: Array<{ value: string; count: number }>;
};

export async function listProgramInvoices(params: {
  programId: string;
  /** Only this application's invoices. */
  applicationId?: string;
  page?: number;
  limit?: number;
  status?: string;
  search?: string;
  paymentMethod?: string;
  tierId?: string;
  feeType?: string;
  applicationStatus?: string;
  followUpStatus?:
    | "participant_cancelled"
    | "payment_cancelled_issue"
    | "payment_failed"
    | "manual_proof_rejected"
    | "payment_processing_stuck"
    | "all_problems";
  payerType?: "all" | "participant" | "ambassador";
  currency?: string;
  dateFrom?: string;
  dateTo?: string;
  paidFrom?: string;
  paidTo?: string;
  minAmount?: number;
  maxAmount?: number;
  sortBy?: "createdAt" | "paidAt" | "amount" | "updatedAt";
  sortOrder?: "asc" | "desc";
}): Promise<{
  data: InvoiceListItem[];
  meta: PaginatedMeta;
  summary: InvoiceSummary;
  overallSummary: InvoiceSummary;
  metrics: InvoiceMetrics;
  filters: InvoiceFilterOptions;
}> {
  const q = new URLSearchParams({ programId: params.programId });
  if (params.applicationId) q.set("applicationId", params.applicationId);
  if (params.page) q.set("page", String(params.page));
  if (params.limit) q.set("limit", String(params.limit));
  if (params.status) q.set("status", params.status);
  if (params.search) q.set("search", params.search);
  if (params.paymentMethod) q.set("paymentMethod", params.paymentMethod);
  if (params.tierId) q.set("tierId", params.tierId);
  if (params.feeType) q.set("feeType", params.feeType);
  if (params.applicationStatus) q.set("applicationStatus", params.applicationStatus);
  if (params.followUpStatus) q.set("followUpStatus", params.followUpStatus);
  if (params.payerType) q.set("payerType", params.payerType);
  if (params.currency) q.set("currency", params.currency);
  if (params.dateFrom) q.set("dateFrom", params.dateFrom);
  if (params.dateTo) q.set("dateTo", params.dateTo);
  if (params.paidFrom) q.set("paidFrom", params.paidFrom);
  if (params.paidTo) q.set("paidTo", params.paidTo);
  if (typeof params.minAmount === "number") q.set("minAmount", String(params.minAmount));
  if (typeof params.maxAmount === "number") q.set("maxAmount", String(params.maxAmount));
  if (params.sortBy) q.set("sortBy", params.sortBy);
  if (params.sortOrder) q.set("sortOrder", params.sortOrder);

  // The TransformInterceptor unwraps { data: [], meta: {}, summary: {} } into
  // { statusCode, data: [], meta: { meta: {...}, summary: {...} } }
  // so we must use a raw fetch (not request()) to preserve the full structure.
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${getAccessToken()}`);
  const res = await fetch(buildApiUrl(`/admin/payments/invoices?${q.toString()}`), { headers });
  if (!res.ok) throw new Error(await readErrorMessage(res));

  const payload = await res.json() as {
    data?: InvoiceListItem[];
    meta?: Record<string, unknown> & {
      meta?: PaginatedMeta;
      summary?: InvoiceSummary;
      overallSummary?: InvoiceSummary;
      metrics?: InvoiceMetrics;
      filters?: InvoiceFilterOptions;
    };
  };

  const data = (payload.data ?? []) as InvoiceListItem[];
  const rawMeta = (payload.meta ?? {}) as Record<string, unknown> & {
    meta?: PaginatedMeta;
    summary?: InvoiceSummary;
    overallSummary?: InvoiceSummary;
    metrics?: InvoiceMetrics;
    filters?: InvoiceFilterOptions;
  };
  const meta = (rawMeta.meta ?? rawMeta) as PaginatedMeta;
  const defaultSummary: InvoiceSummary = {
    paid: { count: 0, amount: 0 },
    unpaid: { count: 0, amount: 0 },
    processing: { count: 0, amount: 0 },
    failed: { count: 0, amount: 0 },
    cancelled: { count: 0, amount: 0 },
    refunded: { count: 0, amount: 0 },
  };
  const summary = (rawMeta.summary ?? defaultSummary) as InvoiceSummary;
  const overallSummary = (rawMeta.overallSummary ?? defaultSummary) as InvoiceSummary;
  const metrics = (rawMeta.metrics ?? {
    totalInvoices: 0,
    totalAmount: 0,
    paidAmount: 0,
    outstandingAmount: 0,
    collectionRate: 0,
    averagePaidAmount: 0,
  }) as InvoiceMetrics;
  const filters = (rawMeta.filters ?? {
    tiers: [],
    paymentMethods: [],
    currencies: [],
    applicationStatuses: [],
    invoiceStatuses: [],
    followUpStatuses: [],
    feeTypes: [],
  }) as InvoiceFilterOptions;

  return { data, meta, summary, overallSummary, metrics, filters };
}

export function getProgramInvoice(id: string): Promise<InvoiceDetail> {
  return request<InvoiceDetail>(`/admin/payments/invoices/${id}`);
}

// Country is free text on the participant record, so ranking is by paid
// invoice count (currency-agnostic) with amounts broken out per currency
// rather than summed into one meaningless figure. See payment-admin.controller.ts.
export type PaymentsByCountryRow = {
  country: string;
  paidCount: number;
  amounts: { currency: string; amount: number }[];
};

export type PaymentsByCountryResponse = {
  data: PaymentsByCountryRow[];
  totalPaidCount: number;
  unknownCount: number;
};

// Raw fetch (not request()) because the meta (totalPaidCount, unknownCount) lives
// alongside `data` in the TransformInterceptor envelope, same reason listProgramInvoices does this.
export async function getPaymentsByCountry(programId: string): Promise<PaymentsByCountryResponse> {
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${getAccessToken()}`);
  const res = await fetch(
    buildApiUrl(`/admin/payments/by-country?programId=${encodeURIComponent(programId)}`),
    { headers },
  );
  if (!res.ok) throw new Error(await readErrorMessage(res));

  const payload = await res.json() as {
    data?: PaymentsByCountryRow[];
    meta?: { totalPaidCount?: number; unknownCount?: number };
  };
  return {
    data: payload.data ?? [],
    totalPaidCount: payload.meta?.totalPaidCount ?? 0,
    unknownCount: payload.meta?.unknownCount ?? 0,
  };
}

export function verifyInvoice(
  id: string,
  action: "approve" | "reject",
  reason?: string,
): Promise<unknown> {
  return request<unknown>(`/admin/payments/invoices/${id}/verify`, {
    method: "POST",
    body: JSON.stringify({ action, reason }),
  });
}

export interface NotifyPaymentIssueResult {
  sent: number;
  skipped: { invoiceId: string; reason: string }[];
}

export function notifyPaymentIssue(invoiceIds: string[]): Promise<NotifyPaymentIssueResult> {
  return request<NotifyPaymentIssueResult>("/admin/payments/notify-payment-issue", {
    method: "POST",
    body: JSON.stringify({ invoiceIds }),
  });
}

export interface ResendReceiptResult {
  sent: boolean;
  email: string;
}

export function resendReceiptEmail(invoiceId: string): Promise<ResendReceiptResult> {
  return request<ResendReceiptResult>("/admin/payments/resend-receipt", {
    method: "POST",
    body: JSON.stringify({ invoiceId }),
  });
}

/**
 * Marking an invoice paid when no settled gateway transaction backs it records a
 * payment that was never captured. The API refuses that unless the caller opts in
 * explicitly with a written justification, replying with errorCode
 * MANUAL_OVERRIDE_REQUIRED. Pass `override` to confirm after the admin has.
 */
export function updateProgramInvoiceStatus(
  id: string,
  status: "unpaid" | "paid" | "processing" | "failed" | "cancelled" | "refunded",
  reason?: string,
  override?: { overrideReason: string },
): Promise<InvoiceListItem> {
  return request<InvoiceListItem>(`/admin/payments/invoices/${id}/status`, {
    method: "PATCH",
    body: JSON.stringify({
      status,
      reason,
      ...(override ? { manualOverride: true, overrideReason: override.overrideReason } : {}),
    }),
  });
}

// ─── Revenue / Finance ────────────────────────────────────────────────────────

/**
 * Shared KPI shape for both the per-program and platform-wide revenue
 * endpoints. Fee/net figures are config-based ESTIMATES (not settled MDR
 * figures from the payment gateway) — always label them as such in the UI.
 * `unbackfilledCount` is the number of paid invoices whose fee/net could not
 * be computed yet (legacy invoices not yet backfilled) — surface it as an
 * informational banner, never silently treat it as zero.
 */
export type RevenueKpis = {
  grossIdr: number;
  grossUsd: number;
  feeIdr: number;
  netIdr: number;
  netUsd: number;
  paidCount: number;
  processingCount: number;
  unpaidCount: number;
  failedCount: number;
  cancelledCount: number;
  refundedCount: number;
  collectionRate: number;
  unbackfilledCount: number;
};

export type RevenueMonthPoint = {
  label: string;
  grossIdr: number;
  feeIdr: number;
  netIdr: number;
};

export type RevenueByPaymentMethod = {
  method: string;
  grossIdr: number;
  count: number;
};

export type RevenueByTier = {
  tierId: string;
  tierName: string;
  grossIdr: number;
  count: number;
};

export type RevenueByProgram = {
  programId: string;
  programName: string;
  grossIdr: number;
  netIdr: number;
  paidCount: number;
};

export type RevenueByBrand = {
  brandId: string;
  brandName: string;
  grossIdr: number;
  netIdr: number;
  paidCount: number;
};

export type ProgramRevenueStats = {
  kpis: RevenueKpis;
  revenueByMonth: RevenueMonthPoint[];
  byPaymentMethod: RevenueByPaymentMethod[];
  byTier: RevenueByTier[];
};

export type PlatformRevenueStats = {
  kpis: RevenueKpis;
  revenueByMonth: RevenueMonthPoint[];
  byProgram: RevenueByProgram[];
  byBrand: RevenueByBrand[];
};

export function getProgramRevenueStats(programId: string): Promise<ProgramRevenueStats> {
  return request<ProgramRevenueStats>(`/stats/admin/programs/${programId}/revenue`);
}

/**
 * One application whose already-paid/processing registration fee no longer
 * matches its current fully_funded/self_funded category (an admin switched
 * the category after the fee was paid; the invoice is deliberately left
 * untouched). See RegistrationFeeMismatchRowDto on the API.
 */
export type RegistrationFeeMismatchRow = {
  applicationId: string;
  participantFullName: string;
  participantEmail: string | null;
  currentCategory: string;
  invoicedCategory: string;
  invoiceId: string;
  invoiceStatus: string;
  amountPaid: number;
  currency: string;
  paidAt: string | null;
  currentTierPrice: number | null;
  difference: number | null;
};

export type RegistrationFeeMismatchList = {
  rows: RegistrationFeeMismatchRow[];
  total: number;
};

export function getRegistrationFeeMismatches(
  programId: string,
  params?: { limit?: number; offset?: number },
): Promise<RegistrationFeeMismatchList> {
  const q = new URLSearchParams({ programId });
  if (params?.limit) q.set("limit", String(params.limit));
  if (params?.offset) q.set("offset", String(params.offset));
  return request<RegistrationFeeMismatchList>(`/applications/registration-fee-mismatches?${q.toString()}`);
}

export function getPlatformRevenueStats(params?: { brandId?: string }): Promise<PlatformRevenueStats> {
  const q = new URLSearchParams();
  if (params?.brandId) q.set("brandId", params.brandId);
  const qs = q.toString();
  return request<PlatformRevenueStats>(`/stats/admin/revenue${qs ? `?${qs}` : ""}`);
}

export type RevenueTransactionRow = {
  invoiceId: string;
  applicationId: string;
  programId: string;
  programName: string;
  participantName: string;
  grossAmount: number;
  currency: string;
  // Null when the underlying invoice hasn't been backfilled yet — render as
  // "—" in the UI, never coerce to 0.
  feeIdr: number | null;
  netIdr: number | null;
  paymentMethod: string | null;
  status: InvoiceStatus;
  paidAt: string | null;
  createdAt: string;
  externalTransactionId: string | null;
};

export type RevenueTransactionsMeta = PaginatedMeta & {
  summary: { unbackfilledCount: number };
};

export type RevenueTransactionsFilters = {
  page?: number;
  limit?: number;
  status?: InvoiceStatus;
  currency?: string;
  programId?: string;
  brandId?: string;
  paymentMethod?: string;
  dateFrom?: string;
  dateTo?: string;
  paidFrom?: string;
  paidTo?: string;
};

function buildRevenueTransactionsQuery(params: RevenueTransactionsFilters): URLSearchParams {
  const q = new URLSearchParams();
  if (params.page) q.set("page", String(params.page));
  if (params.limit) q.set("limit", String(params.limit));
  if (params.status) q.set("status", params.status);
  if (params.currency) q.set("currency", params.currency);
  if (params.programId) q.set("programId", params.programId);
  if (params.brandId) q.set("brandId", params.brandId);
  if (params.paymentMethod) q.set("paymentMethod", params.paymentMethod);
  if (params.dateFrom) q.set("dateFrom", params.dateFrom);
  if (params.dateTo) q.set("dateTo", params.dateTo);
  if (params.paidFrom) q.set("paidFrom", params.paidFrom);
  if (params.paidTo) q.set("paidTo", params.paidTo);
  return q;
}

// Mirrors listProgramInvoices: the TransformInterceptor nests pagination meta
// plus a `summary` sibling under `meta`, so a raw fetch is used to preserve
// `summary` instead of the standard requestPaginated() wrapper.
export async function listRevenueTransactions(
  params: RevenueTransactionsFilters,
): Promise<{ data: RevenueTransactionRow[]; meta: RevenueTransactionsMeta }> {
  const q = buildRevenueTransactionsQuery(params);
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${getAccessToken()}`);
  const res = await fetch(buildApiUrl(`/stats/admin/revenue/transactions?${q.toString()}`), { headers });
  if (!res.ok) throw new Error(await readErrorMessage(res));

  const payload = (await res.json()) as {
    data?: RevenueTransactionRow[];
    meta?: Record<string, unknown> & {
      meta?: PaginatedMeta;
      summary?: { unbackfilledCount: number };
    };
  };

  const data = (payload.data ?? []) as RevenueTransactionRow[];
  const rawMeta = (payload.meta ?? {}) as Record<string, unknown> & {
    meta?: PaginatedMeta;
    summary?: { unbackfilledCount: number };
  };
  const paginationMeta = (rawMeta.meta ?? rawMeta) as PaginatedMeta;
  const summary = rawMeta.summary ?? { unbackfilledCount: 0 };

  return { data, meta: { ...paginationMeta, summary } };
}

// Export ignores pagination — it exports every row matching the filters, not
// just the current page — so `page`/`limit` are intentionally excluded here.
export function exportRevenueTransactionsExcel(
  params: Omit<RevenueTransactionsFilters, "page" | "limit">,
): Promise<void> {
  const q = buildRevenueTransactionsQuery(params);
  const date = new Date().toISOString().slice(0, 10);
  return triggerFileDownload(
    buildApiUrl(`/stats/admin/revenue/transactions/export?${q.toString()}`),
    `revenue-transactions-${date}.xlsx`,
  );
}

// ─── Ambassadors ──────────────────────────────────────────────────────────────

export type Ambassador = {
  id: string;
  userId: string;
  programId: string;
  fullName: string;
  phoneNumber: string | null;
  referralCode: string;
  institution: string | null;
  gender: string | null;
  totalReferrals: number;
  successfulReferrals: number;
  isActive: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  user?: { email: string };
  program?: { id: string; name: string; slug: string } | null;
  shareLink?: string | null;
};

export type AmbassadorListMeta = { total: number; page: number; limit: number; lastPage: number };

export type AmbassadorDetail = Ambassador & {
  activatedAt?: string | null;
  deactivatedAt?: string | null;
  programName?: string;
  analytics?: {
    statusCounts: {
      referred: number;
      registered: number;
      applied: number;
      accepted: number;
      completed: number;
    };
    // Per-programme breakdown of the same counts. An ambassador's code is
    // brand-wide, so statusCounts above is their whole-brand performance
    // while this is what a programme-scoped page should show. Computed
    // server-side over every referral, so it is not limited by the paginated
    // referrals list this page renders.
    statusCountsByProgram?: Array<{
      programId: string;
      programName: string;
      referred: number;
      registered: number;
      applied: number;
      accepted: number;
      completed: number;
    }>;
    // Only present when the detail call is made with `from`/`to`. Unlike
    // statusCounts(ByProgram) above (current status, one bucket per referral),
    // each of these counts "reached this stage inside the window" — a single
    // referral can land in several of the five buckets at once. Do not treat
    // these as interchangeable with statusCounts; they answer a different
    // question ("how many touched APPLIED in July") not "where do referrals
    // stand today".
    reachedCounts?: {
      referred: number;
      registered: number;
      applied: number;
      accepted: number;
      completed: number;
    };
    reachedCountsByProgram?: Array<{
      programId: string;
      programName: string;
      referred: number;
      registered: number;
      applied: number;
      accepted: number;
      completed: number;
    }>;
    averageConversionDays: number | null;
  };
};

export type AmbassadorReferral = {
  id: string;
  status: string;
  participantId: string;
  participantName: string | null;
  participantEmail?: string | null;
  programId: string;
  programName: string;
  referredAt: string;
  registeredAt?: string | null;
  appliedAt?: string | null;
  acceptedAt?: string | null;
  completedAt?: string | null;
  daysToRegister?: number | null;
  daysToApply?: number | null;
  daysToAccept?: number | null;
  totalConversionDays?: number | null;
};

export type AmbassadorReferralsMeta = { total: number; page: number; limit: number; lastPage: number };

export async function listAmbassadors(params: {
  programId?: string;
  search?: string;
  page?: number;
  limit?: number;
  sortBy?: 'fullName' | 'referralCode' | 'institution' | 'isActive' | 'totalReferrals' | 'successfulReferrals' | 'lastReferralAt' | 'createdAt';
  sortOrder?: 'asc' | 'desc';
}): Promise<{ data: Ambassador[]; meta: AmbassadorListMeta }> {
  const q = new URLSearchParams();
  if (params.programId) q.set("programId", params.programId);
  if (params.search) q.set("search", params.search);
  if (params.page) q.set("page", String(params.page));
  if (params.limit) q.set("limit", String(params.limit));
  if (params.sortBy) q.set("sortBy", params.sortBy);
  if (params.sortOrder) q.set("sortOrder", params.sortOrder);
  // Handler returns { data: array, meta } → TransformInterceptor Pattern-1 extracts array.
  // Must use raw fetch to preserve meta alongside data.
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${getAccessToken()}`);
  const res = await fetch(buildApiUrl(`/admin/ambassadors?${q}`), { headers });
  if (!res.ok) throw new Error(await readErrorMessage(res));
  const payload = await res.json();
  const data: Ambassador[] = Array.isArray(payload.data) ? payload.data : [];
  const rawMeta = (payload.meta ?? {}) as { meta?: AmbassadorListMeta };
  const meta: AmbassadorListMeta = (rawMeta.meta ?? rawMeta) as AmbassadorListMeta ?? { total: 0, page: 1, limit: 20, lastPage: 1 };
  return { data, meta };
}

export function createAmbassador(data: {
  email: string;
  fullName: string;
  programId: string;
  phoneNumber?: string;
  institution?: string;
  gender?: string;
  notes?: string;
}): Promise<Ambassador> {
  return request<Ambassador>("/admin/ambassadors", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export function updateAmbassador(
  id: string,
  data: { fullName?: string; phoneNumber?: string; institution?: string; gender?: string; notes?: string },
): Promise<Ambassador> {
  return request<Ambassador>(`/admin/ambassadors/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export function activateAmbassador(id: string): Promise<unknown> {
  return request<unknown>(`/admin/ambassadors/${id}/activate`, { method: "PATCH" });
}

export function deactivateAmbassador(id: string): Promise<unknown> {
  return request<unknown>(`/admin/ambassadors/${id}/deactivate`, { method: "PATCH" });
}

export function deleteAmbassador(id: string): Promise<unknown> {
  return request<unknown>(`/admin/ambassadors/${id}`, { method: "DELETE" });
}

/**
 * `from`/`to` are optional ISO date strings (YYYY-MM-DD). When supplied, the
 * API additionally returns `analytics.reachedCounts(ByProgram)` scoped to
 * that window, alongside the untouched all-time fields — omit both to get
 * exactly today's default response.
 */
export function getAmbassador(id: string, params?: { from?: string; to?: string }): Promise<AmbassadorDetail> {
  const q = new URLSearchParams();
  if (params?.from) q.set("from", params.from);
  if (params?.to) q.set("to", params.to);
  const qs = q.toString();
  return request<AmbassadorDetail>(`/admin/ambassadors/${id}${qs ? `?${qs}` : ""}`);
}

export async function getAmbassadorReferrals(id: string, page = 1): Promise<{ data: AmbassadorReferral[]; meta: AmbassadorReferralsMeta }> {
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${getAccessToken()}`);
  const res = await fetch(buildApiUrl(`/admin/ambassadors/${id}/referrals?page=${page}`), { headers });
  if (!res.ok) throw new Error(await readErrorMessage(res));
  const payload = await res.json();
  const data: AmbassadorReferral[] = Array.isArray(payload.data) ? payload.data : [];
  const candidate = ((payload.meta ?? {}) as {
    total?: number;
    page?: number;
    limit?: number;
    totalPages?: number;
    lastPage?: number;
    meta?: {
      total?: number;
      page?: number;
      limit?: number;
      totalPages?: number;
      lastPage?: number;
    };
  }).meta ?? (payload.meta ?? {});
  const meta: AmbassadorReferralsMeta = {
    total: typeof candidate.total === "number" ? candidate.total : 0,
    page: typeof candidate.page === "number" ? candidate.page : page,
    limit: typeof candidate.limit === "number" ? candidate.limit : 20,
    lastPage:
      typeof candidate.lastPage === "number"
        ? candidate.lastPage
        : typeof candidate.totalPages === "number"
          ? candidate.totalPages
          : 1,
  };
  return { data, meta };
}

export type AmbassadorRecapStage = 'referred' | 'registered' | 'applied' | 'accepted' | 'completed';

export type AmbassadorRecapMonth = { key: string; label: string };

export type AmbassadorRecapRow = {
  ambassadorId: string;
  ambassadorName: string;
  referralCode: string;
  /** Keyed by month `key` (e.g. "2026-07") — every month in `months` is present, zeros included. */
  counts: Record<string, number>;
  total: number;
};

export type AmbassadorRecapResponse = {
  stage: AmbassadorRecapStage;
  months: AmbassadorRecapMonth[];
  rows: AmbassadorRecapRow[];
  totals: { byMonth: Record<string, number>; total: number };
};

/**
 * Programme-level "who reached this stage, by month" recap — the row/column
 * shape ops keeps by hand in the "REKAP AFFILIATE AYFN" spreadsheet. Month
 * boundaries are computed server-side in Asia/Jakarta, not UTC.
 */
export function getAmbassadorRecap(params: {
  programId: string;
  stage?: AmbassadorRecapStage;
  from?: string;
  to?: string;
}): Promise<AmbassadorRecapResponse> {
  const q = new URLSearchParams();
  q.set("programId", params.programId);
  if (params.stage) q.set("stage", params.stage);
  if (params.from) q.set("from", params.from);
  if (params.to) q.set("to", params.to);
  return request<AmbassadorRecapResponse>(`/admin/ambassadors/recap?${q}`);
}

export function resendAmbassadorCredentials(id: string): Promise<{ message: string }> {
  return request<{ message: string }>(`/admin/ambassadors/${id}/resend-credentials`, {
    method: "POST",
  });
}

// ─── Reporting Exports ────────────────────────────────────────────────────────

async function triggerFileDownload(
  url: string,
  defaultFilename: string,
): Promise<void> {
  const response = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${getAccessToken()}` },
  });

  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }

  const blob = await response.blob();
  const filename =
    extractDownloadFilename(response.headers.get("content-disposition")) ??
    defaultFilename;

  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(objectUrl);
}

export function exportUsersExcel(): Promise<void> {
  const date = new Date().toISOString().slice(0, 10);
  return triggerFileDownload(
    buildApiUrl("/reporting/users/export"),
    `users-export-${date}.xlsx`,
  );
}

export function exportParticipantsExcel(): Promise<void> {
  const date = new Date().toISOString().slice(0, 10);
  return triggerFileDownload(
    buildApiUrl("/reporting/participants/export"),
    `participants-export-${date}.xlsx`,
  );
}

export function exportPaymentsExcel(): Promise<void> {
  const date = new Date().toISOString().slice(0, 10);
  return triggerFileDownload(
    buildApiUrl("/reporting/payments/export"),
    `payments-export-${date}.xlsx`,
  );
}

export function exportProgramPaymentsExcel(params: {
  programId: string;
  status?: string;
  search?: string;
  paymentMethod?: string;
  tierId?: string;
  feeType?: string;
  applicationStatus?: string;
  followUpStatus?:
    | "participant_cancelled"
    | "payment_cancelled_issue"
    | "payment_failed"
    | "manual_proof_rejected"
    | "payment_processing_stuck"
    | "all_problems";
  payerType?: "all" | "participant" | "ambassador";
  currency?: string;
  dateFrom?: string;
  dateTo?: string;
  paidFrom?: string;
  paidTo?: string;
  minAmount?: number;
  maxAmount?: number;
}): Promise<void> {
  const date = new Date().toISOString().slice(0, 10);
  // Mirrors listProgramInvoices's query params exactly so the exported file
  // always matches whatever filters are active on the visible table.
  const q = new URLSearchParams();
  q.set("programId", params.programId);
  if (params.status) q.set("status", params.status);
  if (params.search) q.set("search", params.search);
  if (params.paymentMethod) q.set("paymentMethod", params.paymentMethod);
  if (params.tierId) q.set("tierId", params.tierId);
  if (params.feeType) q.set("feeType", params.feeType);
  if (params.applicationStatus) q.set("applicationStatus", params.applicationStatus);
  if (params.followUpStatus) q.set("followUpStatus", params.followUpStatus);
  if (params.payerType) q.set("payerType", params.payerType);
  if (params.currency) q.set("currency", params.currency);
  if (params.dateFrom) q.set("dateFrom", params.dateFrom);
  if (params.dateTo) q.set("dateTo", params.dateTo);
  if (params.paidFrom) q.set("paidFrom", params.paidFrom);
  if (params.paidTo) q.set("paidTo", params.paidTo);
  if (typeof params.minAmount === "number") q.set("minAmount", String(params.minAmount));
  if (typeof params.maxAmount === "number") q.set("maxAmount", String(params.maxAmount));
  return triggerFileDownload(
    buildApiUrl(`/reporting/payments/export?${q.toString()}`),
    `payments-${params.programId}-${date}.xlsx`,
  );
}

export function downloadInvoiceProof(invoiceId: string, fileName?: string): Promise<void> {
  return triggerFileDownload(
    buildApiUrl(`/admin/payments/invoices/${invoiceId}/proof`),
    fileName ?? `payment-proof-${invoiceId}`,
  );
}

export function exportAuditLogsExcel(): Promise<void> {
  const date = new Date().toISOString().slice(0, 10);
  return triggerFileDownload(
    buildApiUrl("/reporting/audit-logs/export"),
    `audit-logs-${date}.xlsx`,
  );
}

// ─── Platform audit log ──────────────────────────────────────────────────────

/** A data_change_logs row as GET /admin/audit-logs returns it. State blobs are untrusted: render as text only. */
export type AuditLogEntry = {
  id: string;
  createdAt: string;
  action: string;
  entityType: string;
  entityId: string | null;
  changedFields: string[];
  beforeState: unknown;
  afterState: unknown;
  actorType: string;
  actorId: string | null;
  source: string | null;
  endpoint: string | null;
  httpMethod: string | null;
  event: string | null;
  ipAddress: string | null;
  riskLevel: string;
  reason: string | null;
  status: string | null;
  errorMessage: string | null;
};

export type AdminSecurityEvent = {
  id: string;
  createdAt: string;
  eventType: string;
  eventStatus: string;
  ipAddress: string | null;
  userAgent: string | null;
  adminId: string | null;
  adminName: string | null;
  adminEmail: string | null;
};

export function listAuditLogs(
  filters: AuditActivityFilters,
  page: number,
  limit: number,
): Promise<Paginated<AuditLogEntry>> {
  return requestPaginated<AuditLogEntry>(`/admin/audit-logs?${buildActivityQuery(filters, { page, limit })}`);
}

export function listEntityAuditHistory(
  entityType: string,
  entityId: string,
  page: number,
  limit: number,
): Promise<Paginated<AuditLogEntry>> {
  const path = `/admin/audit-logs/entity/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}`;
  return requestPaginated<AuditLogEntry>(`${path}?page=${page}&limit=${limit}`);
}

/** Same filters as the list, no paging. The route streams an .xlsx workbook. */
export function exportAuditLogs(filters: AuditActivityFilters): Promise<void> {
  const date = new Date().toISOString().slice(0, 10);
  return triggerFileDownload(
    buildApiUrl(`/admin/audit-logs/export?${buildActivityQuery(filters)}`),
    `admin-activity-${date}.xlsx`,
  );
}

export function listAdminSecurityEvents(
  filters: SecurityEventFilters,
  page: number,
  limit: number,
): Promise<Paginated<AdminSecurityEvent>> {
  return requestPaginated<AdminSecurityEvent>(
    `/admin/audit-logs/admin-security-events?${buildSecurityEventsQuery(filters, { page, limit })}`,
  );
}

export function getDeletionInsights(params: { status?: string; page: number; limit: number }): Promise<DeletionInsights> {
  const q = new URLSearchParams({ page: String(params.page), limit: String(params.limit) });
  if (params.status) q.set("status", params.status);
  return request<DeletionInsights>(`/admin/deletion-requests/insights?${q.toString()}`);
}

// ─── Scoring Rubrics ─────────────────────────────────────────────────────────

export type RubricCriterion = {
  id: string;
  name: string;
  description: string | null | undefined;
  /** Fraction 0-1 as stored in the API response. Use fractionToPercent() to display. */
  weight: number;
  maxScore: number;
  order: number;
};

export type RubricCategory = {
  id: string;
  name: string;
  description: string | null | undefined;
  /** Fraction 0-1 as stored in the API response. */
  weight: number;
  order: number;
  criteria: RubricCriterion[];
};

export type Rubric = {
  id: string;
  programId: string;
  stage: 'application' | 'interview';
  name: string;
  description: string | null | undefined;
  isActive: boolean;
  version: number;
  /** Pass/fail score cutoff for this stage, 0-100. NOT a weight fraction; never percent-converted. */
  passThreshold: number;
  categories: RubricCategory[];
};

export type ScoringRubricsResponse = {
  application: Rubric | null;
  interview: Rubric | null;
};

export type UpsertCriterionInput = {
  id?: string;
  name: string;
  description?: string;
  /** Fraction 0-1. Use percentToFraction() before passing here. */
  weight: number;
  maxScore: number;
  order: number;
};

export type UpsertCategoryInput = {
  id?: string;
  name: string;
  description?: string;
  /** Fraction 0-1. */
  weight: number;
  order: number;
  criteria: UpsertCriterionInput[];
};

export type UpsertRubricInput = {
  name?: string;
  description?: string;
  /** Pass/fail score cutoff for this stage, 0-100. NOT a weight; never percent-converted. */
  passThreshold?: number;
  categories: UpsertCategoryInput[];
};

// ─── Weight conversion helpers ────────────────────────────────────────────────

/** Convert a percentage (0-100) to a fraction (0-1) for the API. */
export function percentToFraction(pct: number): number {
  return pct / 100;
}

/** Convert a fraction (0-1) from the API to a percentage (0-100) for display. */
export function fractionToPercent(frac: number): number {
  return frac * 100;
}

// ─── Scoring Rubric API functions ─────────────────────────────────────────────

export function getScoringRubrics(programId: string): Promise<ScoringRubricsResponse> {
  return request<ScoringRubricsResponse>(`/programs/${programId}/scoring-rubrics`);
}

export function upsertScoringRubric(
  programId: string,
  stage: 'application' | 'interview',
  payload: UpsertRubricInput,
): Promise<Rubric> {
  return request<Rubric>(`/programs/${programId}/scoring-rubrics/${stage}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

// ─── Rubric Versions ─────────────────────────────────────────────────────────

/**
 * Summary of one rubric version, as listed by the version history panel.
 * Mirrors RubricVersionSummaryDto exactly: no `id`, `createdById`, or
 * `passThreshold` fields exist on the server DTO, despite an earlier plan
 * guessing otherwise.
 */
export type RubricVersionSummary = {
  version: number;
  isActive: boolean;
  createdAt: string;
  createdByName: string | null;
  hasSubmittedReviews: boolean;
};

/** All versions of a stage's rubric, newest first (server already sorts). Used by the version history panel. */
export function getScoringRubricVersions(
  programId: string,
  stage: 'application' | 'interview',
): Promise<RubricVersionSummary[]> {
  return request<RubricVersionSummary[]>(
    `/programs/${programId}/scoring-rubrics/versions?stage=${stage}`,
  );
}

/**
 * A single past version's full category/criteria tree, for the read-only
 * history view. The server has no dedicated single-rubric-by-version route;
 * `GET /programs/:programId/scoring-rubrics?stage=&version=` returns the same
 * `{ application, interview }` envelope as the current-rubric endpoint, with
 * only the requested stage populated, so this picks that stage back out.
 */
export async function getScoringRubricVersion(
  programId: string,
  stage: 'application' | 'interview',
  version: number,
): Promise<Rubric> {
  const res = await request<ScoringRubricsResponse>(
    `/programs/${programId}/scoring-rubrics?stage=${stage}&version=${version}`,
  );
  const rubric = stage === 'application' ? res.application : res.interview;
  if (!rubric) {
    throw new ApiError(`No rubric version ${version} found for stage "${stage}".`, 404);
  }
  return rubric;
}

// ─── Application Review (Scoring) ─────────────────────────────────────────────

export type GateState = {
  isOpen: boolean;
  reason: 'open' | 'no_application_review' | 'application_draft' | 'below_threshold';
  applicationTotal: number | null;
  applicationThreshold: number | null;
};

export type ApplicationReviewScoreItem = {
  criterionId: string;
  score: number;
  notes?: string | null;
};

export type ApplicationReviewResponseDto = {
  /** Null until the first draft is saved (GET returns an empty review shaped against the active schema). */
  id: string | null;
  applicationId: string;
  stage: 'application' | 'interview';
  /** The schema this review is pinned to: its own version once created, otherwise the current active one. */
  schemaId: string;
  schemaVersion: number;
  status: 'draft' | 'submitted';
  totalScore: number;
  notes: string | null;
  /** Named scoreItems, not items: the global TransformInterceptor on the API treats any
   *  response object with an `items` array as a paginated list and shreds this DTO into
   *  the envelope's meta. Do not rename this back to `items`. */
  scoreItems: ApplicationReviewScoreItem[];
  rubric: Rubric;
  /** Whether this stage is scoreable right now, and why. */
  gate: GateState;
  hasNewerRubricVersion: boolean;
};

export type UpsertApplicationReviewItemInput = {
  criterionId: string;
  score: number;
  notes?: string;
};

export type UpsertApplicationReviewDto = {
  status: 'draft' | 'submitted';
  notes?: string;
  items: UpsertApplicationReviewItemInput[];
  /** Required when a SUPER_ADMIN overrides a closed interview gate. */
  overrideReason?: string;
};

export function getApplicationReview(
  applicationId: string,
  stage: 'application' | 'interview',
): Promise<ApplicationReviewResponseDto> {
  return request<ApplicationReviewResponseDto>(
    `/applications/${applicationId}/review?stage=${stage}`,
  );
}

/**
 * Creates or updates the application review for a stage. The server returns
 * 409 when there is no active rubric for this program/stage, or when the
 * interview gate is closed; it returns 400 with a structured
 * `{ message, errors: [{ path, message }] }` body for field-level validation
 * failures. Both surface through the thrown `ApiError` (`.status` and
 * `.fieldErrors`) rather than being flattened into a generic message string.
 */
export function upsertApplicationReview(
  applicationId: string,
  stage: 'application' | 'interview',
  payload: UpsertApplicationReviewDto,
): Promise<ApplicationReviewResponseDto> {
  return request<ApplicationReviewResponseDto>(
    `/applications/${applicationId}/review?stage=${stage}`,
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    },
  );
}

/**
 * Resend webhook verdict + LOA download state, shared by the batch dialog and
 * the email search. Mirrors LoaDeliveryFieldsDto (services/api). All dates are
 * ISO strings; deliveryStatus is null until a webhook has reported.
 */
export type LoaDeliveryFields = {
  deliveryStatus: "delivered" | "bounced" | "complained" | "delayed" | null;
  deliveredAt: string | null;
  bouncedAt: string | null;
  bounceType: string | null;
  complainedAt: string | null;
  deliveryUpdatedAt: string | null;
  /** 0 = the participant has never downloaded the letter. */
  downloadCount: number;
  firstDownloadedAt: string | null;
};

/**
 * Per-recipient delivery status for one LOA release batch.
 * Mirrors GetLoaBatchRecipientSendsHandler (services/api).
 */
export type LoaRecipientSend = LoaDeliveryFields & {
  participantId: string;
  participantName: string;
  /** The address the email was actually addressed to, as of release time. */
  email: string;
  status: "pending" | "sent" | "failed";
  providerMessageId: string | null;
  errorMessage: string | null;
  attemptCount: number;
  /** ISO datetime string, null unless the send succeeded */
  sentAt: string | null;
};

/**
 * A submitted/accepted applicant whose payment date falls outside EVERY
 * released batch window — they are never selected for the LOA-ready email and
 * leave no trace anywhere, so they are surfaced explicitly.
 */
export type UncoveredParticipant = {
  applicationId: string;
  participantId: string;
  participantName: string;
  email: string;
  /** ISO datetime string. Display context only ("when did this person apply") — coverage is decided by payment date. */
  submittedAt: string | null;
};

export type LoaBatchRecipientSends = {
  batchId: string;
  /** False for batches released before per-recipient logging existed. */
  hasSendLog: boolean;
  summary: {
    total: number;
    pending: number;
    sent: number;
    failed: number;
    delivered: number;
    bounced: number;
    complained: number;
  };
  recipients: LoaRecipientSend[];
  /** True total; `uncoveredParticipants` below is capped at 100. */
  uncoveredParticipantCount: number;
  uncoveredParticipants: UncoveredParticipant[];
  /** How many of the uncovered an existing UNRELEASED batch would cover. */
  coveredByUnreleasedBatchCount: number;
  unreleasedBatchNames: string[];
};

export function getLoaBatchRecipientSends(
  programId: string,
  batchId: string,
): Promise<LoaBatchRecipientSends> {
  return request<LoaBatchRecipientSends>(
    `/programs/${programId}/loa-batches/${batchId}/recipient-sends`,
  );
}

/**
 * One row of the program-wide email lookup. Mirrors LoaSendSearchResultDto
 * (services/api); the endpoint returns a bare array (unwrapped from `data`).
 */
export type LoaSendSearchResult = LoaDeliveryFields & {
  id: string;
  batchId: string;
  batchName: string;
  participantId: string;
  participantName: string;
  email: string;
  status: "pending" | "sent" | "failed";
  /** Resend message id, the proof that the provider accepted the email. */
  providerMessageId: string | null;
  errorMessage: string | null;
  attemptCount: number;
  /** ISO datetime string, null unless the send succeeded */
  sentAt: string | null;
};

export function searchLoaSends(
  programId: string,
  email: string,
): Promise<LoaSendSearchResult[]> {
  return request<LoaSendSearchResult[]>(
    `/programs/${programId}/loa-sends?email=${encodeURIComponent(email)}`,
  );
}

// ─── Participant Reminders ────────────────────────────────────────────────────

/**
 * An admin-drafted, admin-scheduled reminder email to a computed audience.
 * Mirrors ParticipantReminderResponseDto (services/api). Dates come as ISO
 * strings over the wire.
 */
export type ParticipantReminderStatus =
  | "draft"
  | "scheduled"
  | "sending"
  | "sent"
  | "cancelled"
  | "failed";

export type ParticipantReminderSendSummary = {
  total: number;
  pending: number;
  sent: number;
  failed: number;
};

export type ParticipantReminder = {
  id: string;
  programId: string;
  /** The participant-list filters the recipients are resolved from at send time. */
  filters: ApplicationFiltersInput;
  subject: string;
  /** Rich-text HTML with {{participant_name}} / {{program_name}} tokens. */
  body: string;
  /** ISO datetime string with an explicit offset; null while still a draft. */
  scheduledAt: string | null;
  status: ParticipantReminderStatus;
  dispatchedAt: string | null;
  sentAt: string | null;
  cancelledAt: string | null;
  /**
   * Audience size snapshotted at dispatch. Null until then; 0 is a real
   * outcome meaning nobody matched the filters when the send time arrived.
   */
  audienceCount: number | null;
  /** The recipient count the admin confirmed when sending or scheduling. */
  confirmedCount: number | null;
  /** Why a `failed` email failed; null otherwise. */
  failureReason: string | null;
  createdAt: string;
  /** Null when the author's admin profile no longer exists. */
  createdBy: { id: string; name: string } | null;
  summary: ParticipantReminderSendSummary;
};

export type ParticipantReminderRecipientSend = {
  participantId: string;
  participantName: string;
  /** The address the email was actually addressed to, as of dispatch time. */
  email: string;
  status: "queued" | "pending" | "sent" | "failed" | "cancelled";
  providerMessageId: string | null;
  errorMessage: string | null;
  attemptCount: number;
  sentAt: string | null;
};

export type ParticipantReminderDetail = ParticipantReminder & {
  /** False before dispatch, and for a reminder that fanned out to nobody. */
  hasSendLog: boolean;
};

/**
 * One person who would receive the reminder if it were sent right now.
 * `applicationStatus: "draft"` is the norm — the registration fee is what
 * gates submission, so most unpaid participants have not submitted yet.
 */
export type ReminderAudienceMember = {
  applicationId: string;
  participantId: string;
  participantName: string;
  email: string;
  applicationStatus: string;
  registrationPaymentStatus: string;
  submittedAt: string | null;
  registeredAt: string;
};

export type ReminderAudiencePreview = {
  /** True total; `members` is capped at `listLimit`. */
  count: number;
  listLimit: number;
  members: ReminderAudienceMember[];
  /** The draft rendered against the first real recipient (sanitised HTML body), preview route only. */
  preview: { subject: string; body: string } | null;
};

export type CreateParticipantReminderInput = {
  filters: ApplicationFiltersInput;
  subject: string;
  body: string;
  /** ISO datetime WITH an explicit offset. Omit both this and sendNow to save a draft. */
  scheduledAt?: string;
  sendNow?: boolean;
  /** The audience size the admin saw; the API answers 409 AUDIENCE_CHANGED if it moved. */
  expectedCount?: number;
  /** Required by the API when the audience is over 1,000. */
  acknowledgedLargeAudience?: boolean;
  /** One UUID per composer session: a retried create returns the saved email instead of a second one. */
  clientRequestId?: string;
};

export type UpdateParticipantReminderInput = Partial<
  Omit<CreateParticipantReminderInput, "scheduledAt" | "clientRequestId">
> & {
  /** A datetime (re)schedules; `null` returns it to a draft. */
  scheduledAt?: string | null;
};

/** Resolves a filter set to its audience right now. Writes nothing. */
export function getReminderAudience(
  programId: string,
  filters: ApplicationFiltersInput,
): Promise<ReminderAudiencePreview> {
  return request<ReminderAudiencePreview>(`/programs/${programId}/reminders/audience`, {
    method: "POST",
    body: JSON.stringify({ filters }),
  });
}

/** Renders a draft against a real recipient. Writes nothing, sends nothing. */
export function previewParticipantReminder(
  programId: string,
  data: { filters: ApplicationFiltersInput; subject: string; body: string },
): Promise<ReminderAudiencePreview> {
  return request<ReminderAudiencePreview>(`/programs/${programId}/reminders/preview`, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export function listParticipantReminders(
  programId: string,
  params?: {
    page?: number;
    limit?: number;
    status?: ParticipantReminderStatus;
    search?: string;
  },
): Promise<Paginated<ParticipantReminder>> {
  const q = new URLSearchParams();
  if (params?.page) q.set("page", String(params.page));
  if (params?.limit) q.set("limit", String(params.limit));
  if (params?.status) q.set("status", params.status);
  if (params?.search) q.set("search", params.search);
  const qs = q.toString();
  return requestPaginated<ParticipantReminder>(
    `/programs/${programId}/reminders${qs ? `?${qs}` : ""}`,
  );
}

export function getParticipantReminder(
  programId: string,
  id: string,
): Promise<ParticipantReminderDetail> {
  return request<ParticipantReminderDetail>(`/programs/${programId}/reminders/${id}`);
}

/** One page of an email's delivery log. */
export function listParticipantReminderRecipients(
  programId: string,
  id: string,
  params?: { page?: number; limit?: number; status?: ParticipantReminderRecipientSend["status"] },
): Promise<Paginated<ParticipantReminderRecipientSend>> {
  const q = new URLSearchParams();
  if (params?.page) q.set("page", String(params.page));
  if (params?.limit) q.set("limit", String(params.limit));
  if (params?.status) q.set("status", params.status);
  const qs = q.toString();
  return requestPaginated<ParticipantReminderRecipientSend>(
    `/programs/${programId}/reminders/${id}/recipients${qs ? `?${qs}` : ""}`,
  );
}

export function createParticipantReminder(
  programId: string,
  data: CreateParticipantReminderInput,
): Promise<ParticipantReminder> {
  return request<ParticipantReminder>(`/programs/${programId}/reminders`, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export function updateParticipantReminder(
  programId: string,
  id: string,
  data: UpdateParticipantReminderInput,
): Promise<ParticipantReminder> {
  return request<ParticipantReminder>(`/programs/${programId}/reminders/${id}`, {
    method: "PUT",
    body: JSON.stringify(data),
  });
}

export function cancelParticipantReminder(
  programId: string,
  id: string,
): Promise<ParticipantReminder> {
  return request<ParticipantReminder>(`/programs/${programId}/reminders/${id}/cancel`, {
    method: "POST",
  });
}

// ─── Readiness ──────────────────────────────────────────────────────────────

export type ReadinessRuleResult = {
  ruleId: string;
  severity: "BLOCKER" | "WARNING" | "INFO";
  status: "pass" | "fail" | "overridden" | "unknown";
  title: string;
  symptom: string;
  fix: { label: string; href: string };
  overrideReason?: string;
};

export type ReadinessReport = {
  results: ReadinessRuleResult[];
  blockerCount: number;
  warningCount: number;
  unknownCount: number;
  isReady: boolean;
  evaluatedAt: string;
};

export function getBrandReadiness(brandId: string): Promise<ReadinessReport> {
  return request<ReadinessReport>(`/readiness/brands/${brandId}`);
}

export function getProgramReadiness(programId: string): Promise<ReadinessReport> {
  return request<ReadinessReport>(`/readiness/programs/${programId}`);
}

// GET /readiness/summary hits the interceptor's fallback branch (bare array
// in `data`, no `meta`), not the paginated {data, meta} shape — verified
// against transform.interceptor.ts. Use request(), not requestPaginated().
export function getReadinessSummary(): Promise<ReadinessSummaryRow[]> {
  return request<ReadinessSummaryRow[]>("/readiness/summary");
}

export function createReadinessOverride(input: {
  subjectType: "brand" | "program";
  subjectId: string;
  ruleId: string;
  reason: string;
}): Promise<{ success: boolean }> {
  return request<{ success: boolean }>("/readiness/overrides", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

// ─── Publishing ─────────────────────────────────────────────────────────────
// Guarded publish/unpublish. `isPublished` is no longer accepted on the
// program update payload (PUT /programs/:id throws) — publishing a program
// must go through these endpoints so the readiness gate runs. A blocked
// publish comes back as a 422 ApiError carrying `blockers`; unpublish is
// never gated.

export async function publishProgram(programId: string): Promise<{ success: boolean }> {
  return request<{ success: boolean }>(`/programs/${programId}/publish`, { method: "POST" });
}

export async function unpublishProgram(programId: string): Promise<{ success: boolean }> {
  return request<{ success: boolean }>(`/programs/${programId}/unpublish`, { method: "POST" });
}

// ─── Brand promotional email (Listmonk) ─────────────────────────────────────

export type EmailButtonStyle = "rounded" | "square" | "pill";

/** Stored theme. A missing key means "use the default". */
export type BrandEmailTheme = {
  fromName?: string;
  fromLocalPart?: string;
  replyTo?: string;
  bannerUrl?: string;
  footerText?: string;
  secondaryColor?: string;
  accentColor?: string;
  buttonStyle?: EmailButtonStyle;
};

export type BrandEmailSyncState = "not_configured" | "never" | "synced" | "failed";

export type BrandEmailThemeResponse = {
  theme: BrandEmailTheme;
  /** What admins get when a field is empty; `fromEmail` is the full address. */
  effective: {
    brandName: string;
    fromName: string;
    fromLocalPart: string;
    fromEmail: string;
    replyTo: string | null;
    bannerUrl: string | null;
    footerText: string;
    primaryColor: string;
    secondaryColor: string;
    accentColor: string;
    buttonStyle: EmailButtonStyle;
  };
  sync: {
    state: BrandEmailSyncState;
    templateId?: number;
    syncedAt?: string;
    error?: string;
  };
};

export function getBrandEmailTheme(brandId: string): Promise<BrandEmailThemeResponse> {
  return request<BrandEmailThemeResponse>(`/brands/${brandId}/email-theme`);
}

/** PUT replaces the whole theme; an empty string clears a field. */
export function saveBrandEmailTheme(
  brandId: string,
  theme: Record<keyof BrandEmailTheme, string>,
): Promise<BrandEmailThemeResponse> {
  return request<BrandEmailThemeResponse>(`/brands/${brandId}/email-theme`, {
    method: "PUT",
    body: JSON.stringify(theme),
  });
}

export function resyncBrandEmailTheme(brandId: string): Promise<BrandEmailThemeResponse> {
  return request<BrandEmailThemeResponse>(`/brands/${brandId}/email-theme/resync`, {
    method: "POST",
  });
}

export async function getBrandEmailPreviewHtml(brandId: string): Promise<string> {
  const { html } = await request<{ html: string }>(`/brands/${brandId}/email-theme/preview`);
  return html;
}

/** Creates a draft Listmonk campaign; 503 = Listmonk not configured, 502 = Listmonk rejected. */
export function createProgramEmailCampaign(
  programId: string,
): Promise<{ campaignId: number; editUrl: string }> {
  return request<{ campaignId: number; editUrl: string }>(
    `/programs/${programId}/email-campaigns`,
    { method: "POST" },
  );
}
