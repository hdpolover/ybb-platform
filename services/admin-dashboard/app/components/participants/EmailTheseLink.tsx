// services/admin-dashboard/app/components/participants/EmailTheseLink.tsx
import Link from "next/link";
import { Mail } from "lucide-react";
import { Button } from "@/src/ui/button";
import { useProgramWriteAccess } from "@/app/hooks/useProgramWriteAccess";
import { programWritePermissions } from "@/lib/admin-access";
import { toQueryString, type ParticipantFilterValues } from "./participant-filters";

/** Opens the Emails composer pre-filled with the list's current filters. */
export function EmailTheseLink({ programId, filters }: { programId: string; filters: ParticipantFilterValues }) {
  const canEmail = useProgramWriteAccess(programId, programWritePermissions.reminders);
  if (!canEmail) return null;
  // toQueryString is "" or "?a=b"; the composer link already has "?compose=1".
  const href = `/programs/${programId}/emails?compose=1${toQueryString(filters).replace(/^\?/, "&")}`;
  return (
    <Button asChild variant="outline" size="sm">
      <Link href={href}>
        <Mail className="h-3.5 w-3.5" aria-hidden="true" />
        Email these people
      </Link>
    </Button>
  );
}
