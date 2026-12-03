"use client";

import { useState } from "react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/src/ui/dialog";
import { Button } from "@/src/ui/button";
import { Input } from "@/src/ui/input";
import { Label } from "@/src/ui/label";
import {
  createLoaBatch,
  updateLoaBatch,
  type LoaBatch,
  type CreateLoaBatchInput,
  type UpdateLoaBatchInput,
} from "@/src/shared/api-client";

// ─── Types ────────────────────────────────────────────────────────────────────

interface LoaBatchDialogProps {
  programId: string;
  /** If provided, the dialog is in edit mode; otherwise create mode. */
  batch?: LoaBatch;
  onClose: () => void;
  /** Called after a successful save so the parent can refetch. */
  onSaved: () => void;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "An unexpected error occurred";
}

/** Convert an ISO datetime or date-only string to YYYY-MM-DD for <input type="date">. */
function toDateInputValue(iso: string | undefined): string {
  if (!iso) return "";
  return iso.slice(0, 10);
}

const OVERLAP_PHRASES = ["overlap", "conflict", "409", "date range"];
function isOverlapError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return OVERLAP_PHRASES.some((p) => lower.includes(p));
}

// ─── Validation ───────────────────────────────────────────────────────────────

interface ValidationError {
  name?: string;
  paymentFrom?: string;
  paymentTo?: string;
}

function validate(
  name: string,
  paymentFrom: string,
  paymentTo: string,
): ValidationError | null {
  const errors: ValidationError = {};
  if (!name.trim()) errors.name = "Batch name is required.";
  if (!paymentFrom) errors.paymentFrom = "Start date is required.";
  if (!paymentTo) errors.paymentTo = "End date is required.";
  if (paymentFrom && paymentTo && paymentFrom > paymentTo) {
    errors.paymentTo = "End date must be on or after start date.";
  }
  return Object.keys(errors).length > 0 ? errors : null;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function LoaBatchDialog({
  programId,
  batch,
  onClose,
  onSaved,
}: LoaBatchDialogProps) {
  const isEdit = !!batch;

  const [name, setName] = useState(batch?.name ?? "");
  const [paymentFrom, setPaymentFrom] = useState(
    toDateInputValue(batch?.paymentFrom),
  );
  const [paymentTo, setPaymentTo] = useState(
    toDateInputValue(batch?.paymentTo),
  );
  const [fieldErrors, setFieldErrors] = useState<ValidationError>({});
  const [apiError, setApiError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setApiError(null);

    const validationErrors = validate(name, paymentFrom, paymentTo);
    if (validationErrors) {
      setFieldErrors(validationErrors);
      return;
    }
    setFieldErrors({});

    setSaving(true);
    try {
      // Convert local YYYY-MM-DD to ISO string (midnight UTC). Do NOT "fix"
      // this to WIB midnight — the API re-anchors both ends with
      // startOfWibDay/endOfWibDay (loa-batch.handlers.ts createBatch/
      // updateBatch), so sending WIB-shifted instants here would double-shift.
      const fromIso = new Date(`${paymentFrom}T00:00:00Z`).toISOString();
      const toIso = new Date(`${paymentTo}T00:00:00Z`).toISOString();

      if (isEdit && batch) {
        const payload: UpdateLoaBatchInput = {
          name: name.trim(),
          paymentFrom: fromIso,
          paymentTo: toIso,
        };
        await updateLoaBatch(programId, batch.id, payload);
        toast.success("Batch updated successfully.");
      } else {
        const payload: CreateLoaBatchInput = {
          name: name.trim(),
          paymentFrom: fromIso,
          paymentTo: toIso,
        };
        await createLoaBatch(programId, payload);
        toast.success("Batch created successfully.");
      }

      onSaved();
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      if (isOverlapError(msg)) {
        setApiError(
          "This date range overlaps an existing batch. Please choose a different date range.",
        );
      } else {
        setApiError(msg);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit Batch" : "Create Batch"}</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Batch Name */}
          <div className="space-y-1.5">
            <Label htmlFor="batch-name">Batch Name</Label>
            <Input
              id="batch-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Wave 1"
            />
            {fieldErrors.name && (
              <p className="text-xs text-red-600">{fieldErrors.name}</p>
            )}
          </div>

          {/* Registration Payment Date From */}
          <div className="space-y-1.5">
            <Label htmlFor="batch-from">Registration Payment Date From</Label>
            <Input
              id="batch-from"
              type="date"
              value={paymentFrom}
              onChange={(e) => setPaymentFrom(e.target.value)}
            />
            {fieldErrors.paymentFrom && (
              <p className="text-xs text-red-600">{fieldErrors.paymentFrom}</p>
            )}
          </div>

          {/* Registration Payment Date To */}
          <div className="space-y-1.5">
            <Label htmlFor="batch-to">Registration Payment Date To</Label>
            <Input
              id="batch-to"
              type="date"
              value={paymentTo}
              onChange={(e) => setPaymentTo(e.target.value)}
            />
            {fieldErrors.paymentTo && (
              <p className="text-xs text-red-600">{fieldErrors.paymentTo}</p>
            )}
          </div>

          {/* API / overlap error */}
          {apiError && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2">
              <p className="text-xs text-red-700">{apiError}</p>
            </div>
          )}

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onClose}
              disabled={saving}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" loading={saving}>
              {isEdit ? "Save Changes" : "Create Batch"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
