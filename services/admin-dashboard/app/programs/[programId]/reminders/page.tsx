// app/programs/[programId]/reminders/page.tsx
import { redirect } from "next/navigation";

// The page moved to /emails; keep old bookmarks working.
export default async function RemindersRedirect({ params }: { params: Promise<{ programId: string }> }) {
  const { programId } = await params;
  redirect(`/programs/${programId}/emails`);
}
