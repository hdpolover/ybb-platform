// services/admin-dashboard/app/programs/[programId]/contacts/page.tsx
"use client";

import { useEffect, useState } from "react";
import { Plus, Upload } from "lucide-react";
import { ConfirmDialog } from "@/src/admin/confirm-dialog";
import { FilterBar } from "@/src/admin/filter-bar";
import { PageHeader } from "@/src/admin/page-header";
import { Button } from "@/src/ui/button";
import { Select } from "@/src/ui/select";
import { getCountryOptions } from "@/lib/country-options";
import {
  listPartnerContacts,
  unsubscribePartnerContact,
  type ContactList,
  type PartnerContact,
} from "@/lib/partner-contacts-api";
import { ContactFormSheet } from "./ContactFormSheet";
import { ContactsTable } from "./ContactsTable";
import { ContactsUploadDialog } from "./ContactsUploadDialog";

const PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 300;

export default function PartnerContactsPage() {
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [type, setType] = useState("");
  const [country, setCountry] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<ContactList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [formTarget, setFormTarget] = useState<PartnerContact | null | undefined>(undefined); // undefined = closed, null = new
  const [uploadOpen, setUploadOpen] = useState(false);
  const [toUnsubscribe, setToUnsubscribe] = useState<PartnerContact | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search]);

  // Bumping reloadKey refetches the current view after a write.
  const [reloadKey, setReloadKey] = useState(0);
  const load = () => setReloadKey((n) => n + 1);

  useEffect(() => {
    let current = true;
    async function fetchContacts() {
      setLoading(true);
      setError(null);
      try {
        const next = await listPartnerContacts({ search: debouncedSearch, type, country, status, page, pageSize: PAGE_SIZE });
        if (current) setData(next);
      } catch (err) {
        if (current) setError(err instanceof Error ? err.message : "Failed to load contacts.");
      } finally {
        if (current) setLoading(false);
      }
    }
    void fetchContacts();
    return () => {
      current = false;
    };
  }, [debouncedSearch, type, country, status, page, reloadKey]);

  const setFilter = (setter: (value: string) => void) => (e: { target: { value: string } }) => {
    setter(e.target.value);
    setPage(1);
  };

  async function handleUnsubscribe() {
    if (!toUnsubscribe) return;
    try {
      await unsubscribePartnerContact(toUnsubscribe.id);
      setNotice("Contact unsubscribed.");
      setToUnsubscribe(null);
      load();
    } catch (err) {
      setToUnsubscribe(null);
      setError(err instanceof Error ? err.message : "Could not unsubscribe this contact.");
    }
  }

  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const hasFilters = Boolean(debouncedSearch || type || country || status);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Partner contacts"
        description="YBB-wide list used for partner and campus emails in Listmonk. Shared across all programs."
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => setUploadOpen(true)}>
              <Upload className="h-3.5 w-3.5" />
              Upload CSV/Excel
            </Button>
            <Button size="sm" onClick={() => setFormTarget(null)}>
              <Plus className="h-3.5 w-3.5" />
              Add contact
            </Button>
          </>
        }
      />

      {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}
      {notice && <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">{notice}</div>}

      <FilterBar
        search={search}
        onSearchChange={setSearch}
        searchPlaceholder="Search name, institution or email"
        resultCount={data ? total : undefined}
        onRefresh={() => void load()}
        refreshing={loading}
        filters={
          <>
            <div className="w-[120px]">
              <Select aria-label="Type" className="h-8 text-xs" value={type} onChange={setFilter(setType)}>
                <option value="">All types</option>
                {["campus", "partner", "media", "other"].map((t) => <option key={t} value={t}>{t[0].toUpperCase() + t.slice(1)}</option>)}
              </Select>
            </div>
            <div className="w-[170px]">
              <Select aria-label="Country" className="h-8 text-xs" value={country} onChange={setFilter(setCountry)}>
                <option value="">All countries</option>
                {getCountryOptions().map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </div>
            <div className="w-[150px]">
              <Select aria-label="Status" className="h-8 text-xs" value={status} onChange={setFilter(setStatus)}>
                <option value="">All statuses</option>
                <option value="subscribed">Subscribed</option>
                <option value="unsubscribed">Unsubscribed</option>
                <option value="blocked">Blocked</option>
              </Select>
            </div>
          </>
        }
      />

      {data === null ? (
        loading && <div className="py-16 text-center text-sm text-zinc-400">Loading contacts…</div>
      ) : (
        <div className={loading ? "opacity-60 transition-opacity" : undefined}>
          <ContactsTable
            contacts={data.contacts}
            hasFilters={hasFilters}
            onEdit={setFormTarget}
            onUnsubscribe={setToUnsubscribe}
            onAdd={() => setFormTarget(null)}
          />
        </div>
      )}

      {total > PAGE_SIZE && (
        <div className="flex items-center justify-end gap-3 text-sm text-zinc-500">
          <span>Page {page} of {totalPages}</span>
          <Button variant="outline" size="sm" disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}>Previous</Button>
          <Button variant="outline" size="sm" disabled={page >= totalPages || loading} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
      )}

      <ContactFormSheet
        open={formTarget !== undefined}
        contact={formTarget ?? null}
        onOpenChange={(open) => !open && setFormTarget(undefined)}
        onSaved={(message) => {
          setFormTarget(undefined);
          setNotice(message);
          load();
        }}
      />

      <ContactsUploadDialog
        open={uploadOpen}
        onOpenChange={setUploadOpen}
        onDone={() => {
          setNotice(null);
          load();
        }}
      />

      <ConfirmDialog
        open={toUnsubscribe !== null}
        onOpenChange={(open) => !open && setToUnsubscribe(null)}
        title="Unsubscribe contact"
        description="They will stop receiving partner emails and can't be re-added later."
        confirmLabel="Unsubscribe"
        onConfirm={handleUnsubscribe}
      />
    </div>
  );
}
