// app/components/reminders/EmailComposer.tsx
"use client";

import { useEffect, useMemo, useState } from "react";
import { createLoader } from "nuqs/server";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/src/ui/dialog";
import { Button } from "@/src/ui/button";
import {
  ApiError,
  createParticipantReminder,
  getReminderAudience,
  updateParticipantReminder,
  type ApplicationFiltersInput,
  type ParticipantReminder,
  type ReminderAudiencePreview,
} from "@/src/shared/api-client";
import { ParticipantFilters, type ParticipantFilterPatch } from "@/app/components/participants/ParticipantFilters";
import {
  participantsFilterParsers,
  toApplicationFilters,
  type ParticipantFilterValues,
} from "@/app/components/participants/participant-filters";
import { ReminderAudienceCard } from "./ReminderAudienceCard";
import { ComposerMessageStep } from "./ComposerMessageStep";
import { hasContent } from "./email-html";
import { ComposerSendStep, LARGE_AUDIENCE, MAX_AUDIENCE, type SendMode } from "./ComposerSendStep";
import { defaultScheduleInputValue, formatWib, fromWibInputValue, toWibInputValue } from "./wib-time";

const AUDIENCE_DEBOUNCE_MS = 400;
const STEPS = ["Recipients", "Message", "Send"] as const;
const DEFAULT_VALUES = createLoader(participantsFilterParsers)("");

export type ComposerStep = 0 | 1 | 2;

interface EmailComposerProps {
  programId: string;
  /** Edit mode when given (draft, scheduled or failed). */
  reminder?: ParticipantReminder;
  /** Prefill for a new email, e.g. from the participant list link. */
  initialFilters?: ApplicationFiltersInput;
  startStep?: ComposerStep;
  ffAnnounced: boolean;
  onClose: () => void;
  onSaved: () => void;
}

type AudienceResult = { key: string; data?: ReminderAudiencePreview; error?: string };

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : "An unexpected error occurred");

export function EmailComposer({
  programId,
  reminder,
  initialFilters,
  startStep = 0,
  ffAnnounced,
  onClose,
  onSaved,
}: EmailComposerProps) {
  const [step, setStep] = useState<ComposerStep>(startStep);
  const [values, setValues] = useState<ParticipantFilterValues>({
    ...DEFAULT_VALUES,
    ...(reminder?.filters ?? initialFilters),
  } as ParticipantFilterValues);
  const [subject, setSubject] = useState(reminder?.subject ?? "");
  const [body, setBody] = useState(reminder?.body ?? "");
  const [mode, setMode] = useState<SendMode>("schedule");
  // A failed email's old send time is in the past; offer the default instead.
  const [scheduledAt, setScheduledAt] = useState(() => {
    const prefilled = toWibInputValue(reminder?.scheduledAt);
    return prefilled && new Date(fromWibInputValue(prefilled)).getTime() > Date.now()
      ? prefilled
      : defaultScheduleInputValue();
  });
  const [acknowledged, setAcknowledged] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // `refresh` forces a re-fetch of the audience after a 409 with unchanged filters.
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<AudienceResult | null>(null);
  // Same key on every send attempt of this composer session, so a retry after a dropped response cannot schedule twice.
  const [clientRequestId] = useState(() => crypto.randomUUID());

  const filters = useMemo(() => toApplicationFilters(values), [values]);
  const key = `${JSON.stringify(filters)}#${refresh}`;

  // The result is only trusted while its key matches the current filters, so a stale
  // count can never be sent as `expectedCount`.
  useEffect(() => {
    let stale = false;
    const timer = setTimeout(() => {
      getReminderAudience(programId, filters)
        .then((data) => !stale && setResult({ key, data }))
        .catch((err) => !stale && setResult({ key, error: errorMessage(err) }));
    }, AUDIENCE_DEBOUNCE_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [programId, filters, key]);

  const current = result?.key === key ? result : null;
  const audience = current?.data ?? null;
  const count = audience?.count ?? 0;
  const sendBlocked =
    saving || count === 0 || count > MAX_AUDIENCE || (count > LARGE_AUDIENCE && !acknowledged);

  function handleFilters(patch: ParticipantFilterPatch) {
    setValues((prev) => ({
      ...prev,
      ...Object.fromEntries(
        Object.entries(patch).map(([k, v]) => [k, v ?? DEFAULT_VALUES[k as keyof ParticipantFilterValues]]),
      ),
    }));
    setNotice(null);
    setAcknowledged(false);
  }

  async function submit(kind: SendMode | "draft") {
    if (kind === "schedule") {
      if (!scheduledAt) return setScheduleError("Pick a send time.");
      if (new Date(fromWibInputValue(scheduledAt)).getTime() <= Date.now()) {
        return setScheduleError("Send time must be in the future.");
      }
    }
    setScheduleError(null);
    setSaving(true);
    const base = { filters, subject, body };
    const send =
      kind === "draft"
        ? {}
        : {
            expectedCount: count,
            ...(count > LARGE_AUDIENCE ? { acknowledgedLargeAudience: true } : {}),
            ...(kind === "now" ? { sendNow: true } : { scheduledAt: fromWibInputValue(scheduledAt) }),
          };
    try {
      // `scheduledAt: null` returns an edited email to draft.
      if (reminder) {
        await updateParticipantReminder(programId, reminder.id, {
          ...base,
          ...send,
          ...(kind === "draft" ? { scheduledAt: null } : {}),
        });
      } else {
        await createParticipantReminder(programId, { ...base, ...send, clientRequestId });
      }
      toast.success(
        kind === "now"
          ? `Sending to ${count.toLocaleString("en-US")} recipients.`
          : kind === "schedule"
            ? `Scheduled for ${formatWib(fromWibInputValue(scheduledAt))}. The list is rechecked when it goes out.`
            : "Saved as a draft. It will not send until you schedule it.",
      );
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.errorCode === "AUDIENCE_CHANGED") {
        setNotice(`The recipient list changed to ${err.count ?? "a different number of"} people. Review it and confirm again.`);
        setAcknowledged(false);
        setRefresh((n) => n + 1);
        setStep(0);
      } else {
        toast.error(errorMessage(err));
      }
    } finally {
      setSaving(false);
    }
  }

  const canNext = step === 0 ? Boolean(audience) : hasContent(body) && subject.trim().length > 0;

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent className="max-h-[92vh] max-w-4xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{reminder ? "Edit email" : "New email"}</DialogTitle>
          <DialogDescription>
            Email participants chosen by the same filters as the participant list. Nothing goes out
            until you send or schedule it on the last step.
          </DialogDescription>
        </DialogHeader>

        <ol className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {STEPS.map((label, i) => (
            <li
              key={label}
              aria-current={i === step ? "step" : undefined}
              className={i === step ? "font-semibold text-blue-700" : "text-zinc-500"}
            >
              {i + 1}. {label}
            </li>
          ))}
        </ol>

        {/* Stays mounted so the search debounce still fires after Next; the Send gate then waits for the new count. */}
        <div hidden={step !== 0} className="space-y-3">
          {notice && (
            <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              {notice}
            </p>
          )}
          <ParticipantFilters
            programId={programId}
            values={values}
            onChange={handleFilters}
            ffAnnounced={ffAnnounced}
          />
          <p className="text-sm text-zinc-600">
            Sending to{" "}
            <span className="font-medium text-zinc-900">
              {Object.keys(filters).length === 0 ? "All applicants" : "applicants matching these filters"}
            </span>
          </p>
          <ReminderAudienceCard audience={audience} loading={!current} error={current?.error ?? null} />
        </div>
        {step === 1 && (
          <ComposerMessageStep
            programId={programId}
            filters={filters}
            subject={subject}
            body={body}
            onSubject={setSubject}
            onBody={setBody}
          />
        )}
        {step === 2 && (
          <ComposerSendStep
            count={count}
            loading={!current}
            error={current?.error ?? null}
            onRetry={() => setRefresh((n) => n + 1)}
            mode={mode}
            onMode={setMode}
            scheduledAt={scheduledAt}
            onScheduledAt={setScheduledAt}
            acknowledged={acknowledged}
            onAcknowledged={setAcknowledged}
            scheduleError={scheduleError}
          />
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          {step > 0 && (
            <Button variant="outline" onClick={() => setStep((step - 1) as ComposerStep)} disabled={saving}>
              Back
            </Button>
          )}
          {step === 2 ? (
            <>
              <Button variant="outline" onClick={() => void submit("draft")} disabled={saving}>
                Save draft
              </Button>
              <Button onClick={() => void submit(mode)} loading={saving} disabled={sendBlocked}>
                {mode === "now" ? "Send now" : "Schedule email"}
              </Button>
            </>
          ) : (
            <Button onClick={() => { setNotice(null); setStep((step + 1) as ComposerStep); }} disabled={!canNext}>
              Next
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
