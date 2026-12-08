// services/admin-dashboard/app/programs/[programId]/contacts/UploadSummary.tsx
"use client";

import { Download } from "lucide-react";
import { Button } from "@/src/ui/button";
import { SKIP_REASON_LABELS, type AddResult, type SkipReason } from "@/lib/partner-contacts-api";

/** Quotes a field only when needed; a leading = + - @ tab or CR is neutralised so a spreadsheet won't run it as a formula. */
export function csvField(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function downloadNotAdded(results: AddResult[]) {
  const lines = [["email", "outcome", "reason"], ...results.map((r) => [r.email, r.outcome, r.reason ?? ""])];
  const csv = lines.map((line) => line.map(csvField).join(",")).join("\n");
  // Leading BOM so Excel on Windows reads the file as UTF-8.
  const url = URL.createObjectURL(new Blob(["﻿", csv], { type: "text/csv;charset=utf-8;" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "partner-contacts-skipped.csv";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

type Props = { results: AddResult[]; unsentRows: number; stopError: string | null };

export function UploadSummary({ results, unsentRows, stopError }: Props) {
  const count = (outcome: AddResult["outcome"]) => results.filter((r) => r.outcome === outcome).length;
  const skippedByReason = new Map<SkipReason | "other", number>();
  for (const r of results) {
    if (r.outcome === "skipped") {
      const key = r.reason ?? "other";
      skippedByReason.set(key, (skippedByReason.get(key) ?? 0) + 1);
    }
  }
  const notAdded = results.filter((r) => r.outcome === "skipped" || r.outcome === "failed");

  return (
    <div className="space-y-4" aria-live="polite">
      {stopError && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          Stopped early: {stopError} {unsentRows.toLocaleString()} rows were not sent. Fix the problem and upload them again.
        </div>
      )}
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ["Added", count("added")],
          ["Updated", count("updated")],
          ["Skipped", count("skipped")],
          ["Failed", count("failed")],
        ].map(([label, value]) => (
          <div key={label} className="rounded-lg border border-zinc-200 bg-white px-3 py-2">
            <dt className="text-xs text-zinc-500">{label}</dt>
            <dd className="text-xl font-semibold text-zinc-900">{(value as number).toLocaleString()}</dd>
          </div>
        ))}
      </dl>
      {skippedByReason.size > 0 && (
        <div>
          <p className="mb-1 text-sm font-medium text-zinc-700">Skipped, by reason</p>
          <ul className="space-y-0.5 text-sm text-zinc-600">
            {[...skippedByReason].map(([reason, n]) => (
              <li key={reason}>
                {n.toLocaleString()} &middot; {reason === "other" ? "Not added" : SKIP_REASON_LABELS[reason]}
              </li>
            ))}
          </ul>
        </div>
      )}
      {count("failed") > 0 && (
        <p className="text-sm text-zinc-600">Failed rows hit an error on the mailing-list side. Upload them again later.</p>
      )}
      {notAdded.length > 0 && (
        <Button variant="outline" size="sm" onClick={() => downloadNotAdded(notAdded)}>
          <Download className="h-3.5 w-3.5" />
          Download skipped rows
        </Button>
      )}
    </div>
  );
}
