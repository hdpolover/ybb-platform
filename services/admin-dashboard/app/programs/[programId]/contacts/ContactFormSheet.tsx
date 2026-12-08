// services/admin-dashboard/app/programs/[programId]/contacts/ContactFormSheet.tsx
"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/src/ui/button";
import { Input } from "@/src/ui/input";
import { Label } from "@/src/ui/label";
import { Select } from "@/src/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/src/ui/sheet";
import { getCountryOptions } from "@/lib/country-options";
import {
  addPartnerContacts,
  SKIP_REASON_LABELS,
  updatePartnerContact,
  type PartnerContact,
  type PartnerContactType,
} from "@/lib/partner-contacts-api";

const TYPES: PartnerContactType[] = ["campus", "partner", "media", "other"];
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Props = {
  open: boolean;
  /** null adds a new contact; a contact edits it (email read-only). */
  contact: PartnerContact | null;
  onOpenChange: (open: boolean) => void;
  onSaved: (message: string) => void;
};

export function ContactFormSheet(props: Props) {
  // Remount per target so the fields start from that contact's values.
  return <ContactForm key={props.contact?.id ?? "new"} {...props} />;
}

function ContactForm({ open, contact, onOpenChange, onSaved }: Props) {
  const [email, setEmail] = useState(contact?.email ?? "");
  const [name, setName] = useState(contact?.name ?? "");
  const [institution, setInstitution] = useState(contact?.institution ?? "");
  const [type, setType] = useState<PartnerContactType | "">(contact?.type ?? "");
  const [country, setCountry] = useState(contact?.country ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    if (!contact && !EMAIL_PATTERN.test(email.trim())) {
      setError("Enter a valid email address.");
      return;
    }
    setSaving(true);
    try {
      if (contact) {
        // Blank fields are left out of the PATCH, so a field can be changed here but not cleared.
        await updatePartnerContact(contact.id, {
          ...(name.trim() ? { name: name.trim() } : {}),
          ...(institution.trim() ? { institution: institution.trim() } : {}),
          ...(type ? { type } : {}),
          ...(country ? { country } : {}),
        });
        onSaved("Contact updated.");
        return;
      }
      const { results } = await addPartnerContacts([
        {
          email: email.trim(),
          ...(name.trim() ? { name: name.trim() } : {}),
          ...(institution.trim() ? { institution: institution.trim() } : {}),
          ...(type ? { type } : {}),
          ...(country ? { country } : {}),
        },
      ]);
      const outcome = results[0];
      if (outcome?.outcome === "added") onSaved("Contact added.");
      else if (outcome?.outcome === "updated") onSaved("Already on the list; empty fields were filled in.");
      else if (outcome?.outcome === "skipped") {
        setError(`Skipped: ${outcome.reason ? SKIP_REASON_LABELS[outcome.reason] : "not added"}.`);
      } else setError("Could not save this contact. Try again.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save this contact.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <SheetContent className="flex w-full flex-col overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{contact ? "Edit contact" : "Add contact"}</SheetTitle>
          <SheetDescription>
            {contact ? "The email address can't be changed." : "Added to the YBB-wide partner list."}
          </SheetDescription>
        </SheetHeader>
        <form onSubmit={handleSubmit} className="flex flex-1 flex-col gap-4" noValidate>
          <div className="space-y-1.5">
            <Label htmlFor="contact-email">Email</Label>
            <Input id="contact-email" type="email" value={email} readOnly={!!contact} required
              onChange={(e) => setEmail(e.target.value)} className={contact ? "bg-zinc-50 text-zinc-500" : undefined} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contact-name">Name</Label>
            <Input id="contact-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contact-institution">Institution</Label>
            <Input id="contact-institution" value={institution} onChange={(e) => setInstitution(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contact-type">Type</Label>
            <Select id="contact-type" value={type} onChange={(e) => setType(e.target.value as PartnerContactType | "")}>
              <option value="">Not set</option>
              {TYPES.map((t) => (
                <option key={t} value={t} className="capitalize">{t}</option>
              ))}
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contact-country">Country</Label>
            <Select id="contact-country" value={country} onChange={(e) => setCountry(e.target.value)}>
              <option value="">Not set</option>
              {getCountryOptions().map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </Select>
          </div>
          {contact && <p className="text-xs text-zinc-500">Fields can be changed here but not cleared.</p>}
          {error && (
            <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>
          )}
          <SheetFooter className="mt-auto">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
            <Button type="submit" loading={saving}>{contact ? "Save changes" : "Add contact"}</Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}
