// app/components/reminders/ComposerSendStep.tsx
"use client";

import { Button } from "@/src/ui/button";
import { Input } from "@/src/ui/input";
import { Label } from "@/src/ui/label";
import { formatCount, recipientLabel } from "./ReminderAudienceCard";

/** The API asks for an acknowledgement above this many recipients (not at exactly this many). */
export const LARGE_AUDIENCE = 1000;
/** Hard cap; above it the API refuses the send. */
export const MAX_AUDIENCE = 20000;

export type SendMode = "now" | "schedule";

interface ComposerSendStepProps {
  count: number;
  /** The audience for the current filters is still being counted. */
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  mode: SendMode;
  onMode: (mode: SendMode) => void;
  scheduledAt: string;
  onScheduledAt: (value: string) => void;
  acknowledged: boolean;
  onAcknowledged: (value: boolean) => void;
  scheduleError: string | null;
}

/** Step 3: send now or schedule (WIB), with the large-audience guard. */
export function ComposerSendStep({
  count,
  loading,
  error,
  onRetry,
  mode,
  onMode,
  scheduledAt,
  onScheduledAt,
  acknowledged,
  onAcknowledged,
  scheduleError,
}: ComposerSendStepProps) {
  if (error) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
        <span>Could not count the recipients: {error}</span>
        <Button size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }
  if (loading) return <p className="text-sm text-zinc-500">Counting recipients…</p>;

  if (count === 0) {
    return <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">No one matches these filters.</p>;
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-zinc-700">
        This goes to <span className="font-semibold tabular-nums">{recipientLabel(count)}</span>. The
        list is checked again when it sends.
      </p>

      {count > MAX_AUDIENCE && (
        <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {formatCount(count)} recipients is over the {formatCount(MAX_AUDIENCE)} limit. Narrow the
          filters in step 1 to send this email.
        </p>
      )}
      {count > LARGE_AUDIENCE && count <= MAX_AUDIENCE && (
        <div className="space-y-1.5 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">
          <p className="text-xs">More than {formatCount(LARGE_AUDIENCE)} people will get this email.</p>
          <label className="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" checked={acknowledged} onChange={(e) => onAcknowledged(e.target.checked)} />
            I&apos;ve checked the recipient list
          </label>
        </div>
      )}

      <div className="space-y-2 rounded-md border border-zinc-200 p-3">
        {(["now", "schedule"] as const).map((value) => (
          <label key={value} className="flex items-center gap-2 text-sm text-zinc-700">
            <input
              type="radio"
              name="send-mode"
              checked={mode === value}
              onChange={() => onMode(value)}
            />
            {value === "now" ? "Send now" : "Schedule"}
          </label>
        ))}
        {mode === "schedule" && (
          <div className="space-y-1.5 pl-6">
            <Label htmlFor="email-scheduled-at">Send time (WIB)</Label>
            <Input
              id="email-scheduled-at"
              type="datetime-local"
              value={scheduledAt}
              onChange={(e) => onScheduledAt(e.target.value)}
            />
            <p className="text-xs text-zinc-500">
              Interpreted as Asia/Jakarta (UTC+7), not your computer&rsquo;s timezone. Sending starts
              within a minute of this time.
            </p>
            {scheduleError && <p className="text-xs text-red-600">{scheduleError}</p>}
          </div>
        )}
      </div>
    </div>
  );
}
