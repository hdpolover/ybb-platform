// services/admin-dashboard/app/programs/[programId]/contacts/page.tsx
"use client";

import { use } from "react";
import { ShieldOff } from "lucide-react";
import { EmptyState } from "@/src/admin/empty-state";
import { useProgramWriteAccess } from "@/app/hooks/useProgramWriteAccess";
import { getRequiredPermissionsForMenuItem } from "@/lib/admin-access";
import { ContactsView } from "./ContactsView";

const MENU_PERMISSIONS = getRequiredPermissionsForMenuItem("partner-contacts");

export default function PartnerContactsPage({ params }: { params: Promise<{ programId: string }> }) {
  const { programId } = use(params);
  // The program layout only checks program access, so a direct URL needs its own gate; the view fetches nothing without it.
  const canManage = useProgramWriteAccess(programId, MENU_PERMISSIONS);

  if (!canManage) {
    return <EmptyState icon={ShieldOff} title="You don't have access to partner contacts" description="Ask an admin for the Manage partner contacts permission." />;
  }
  return <ContactsView />;
}
