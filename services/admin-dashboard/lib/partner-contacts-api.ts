// services/admin-dashboard/lib/partner-contacts-api.ts
import { request } from "@/app/platform/api";

export type PartnerContactType = "campus" | "partner" | "media" | "other";
export type PartnerContactStatus = "subscribed" | "unsubscribed" | "blocked";
export type SkipReason = "invalid_email" | "typo_domain" | "duplicate_in_upload" | "previously_unsubscribed" | "blocked";

export type PartnerContact = {
  id: number;
  email: string;
  name: string;
  institution: string | null;
  type: PartnerContactType | null;
  country: string | null;
  status: PartnerContactStatus;
  addedBy: { id: string; name: string } | null;
  addedAt: string | null;
};

export type PartnerContactInput = {
  email: string;
  name?: string;
  institution?: string;
  type?: PartnerContactType;
  country?: string;
};

export type ContactFilters = { search?: string; type?: string; country?: string; status?: string; page: number; pageSize: number };
export type ContactList = { contacts: PartnerContact[]; total: number; page: number; pageSize: number };

export type AddResult = {
  email: string;
  outcome: "added" | "updated" | "skipped" | "failed";
  reason?: SkipReason;
};
export type AddResponse = {
  results: AddResult[];
  counts: { added: number; updated: number; skipped: number; failed: number };
};

export function listPartnerContacts(filters: ContactFilters): Promise<ContactList> {
  const q = new URLSearchParams({ page: String(filters.page), pageSize: String(filters.pageSize) });
  for (const key of ["search", "type", "country", "status"] as const) {
    const value = filters[key]?.trim();
    if (value) q.set(key, value);
  }
  return request<ContactList>(`/admin/partner-contacts?${q}`);
}

export function addPartnerContacts(contacts: PartnerContactInput[]): Promise<AddResponse> {
  return request<AddResponse>("/admin/partner-contacts", { method: "POST", body: JSON.stringify({ contacts }) });
}

export function updatePartnerContact(
  id: number,
  patch: Partial<Omit<PartnerContactInput, "email">>,
): Promise<PartnerContact> {
  return request<PartnerContact>(`/admin/partner-contacts/${id}`, { method: "PATCH", body: JSON.stringify(patch) });
}

export function unsubscribePartnerContact(id: number): Promise<{ id: number; status: "unsubscribed" }> {
  return request<{ id: number; status: "unsubscribed" }>(`/admin/partner-contacts/${id}`, { method: "DELETE" });
}

export const SKIP_REASON_LABELS: Record<SkipReason, string> = {
  invalid_email: "Invalid email address",
  typo_domain: "Probable typo in the domain",
  duplicate_in_upload: "Duplicate in this upload",
  previously_unsubscribed: "Unsubscribed before, can't be re-added",
  blocked: "Blocked (bounced or reported spam)",
};
