-- Team-wide pin on admin support tickets. Nullable, no backfill: every
-- existing ticket stays unpinned. No index (table is under 1,000 rows).
ALTER TABLE "support_tickets"
  ADD COLUMN IF NOT EXISTS "pinned_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "pinned_by" UUID;
