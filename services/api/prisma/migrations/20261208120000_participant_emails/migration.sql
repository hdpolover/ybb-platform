-- Migration: participant_emails
-- Created: 2026-12-08
-- Turns participant_reminders into a filter-based "Emails" tool: the fixed
-- `audience` enum-ish column is replaced by a free-form `filters` JSON, and the
-- lifecycle gains `failed` (reminder) and `queued`/`cancelled` (send rows).
-- Idempotent: safe to replay.

-- The table has 0 rows in prod. Refuse to drop `audience` if that ever changes,
-- since its values would be lost. Skipped once the column is gone (replay).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'participant_reminders' AND column_name = 'audience'
  ) AND (SELECT count(*) FROM "participant_reminders") > 0 THEN
    RAISE EXCEPTION 'participant_reminders not empty; write a data migration';
  END IF;
END $$;

ALTER TABLE "participant_reminders" DROP CONSTRAINT IF EXISTS "participant_reminders_audience_check";
ALTER TABLE "participant_reminders" DROP COLUMN IF EXISTS "audience";

ALTER TABLE "participant_reminders"
  ADD COLUMN IF NOT EXISTS "filters" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS "confirmed_count" INTEGER,
  ADD COLUMN IF NOT EXISTS "failure_reason" TEXT;

-- CHECK constraints can't be widened in place: drop and re-add.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'participant_reminders_status_check'
      AND table_name = 'participant_reminders'
  ) THEN
    ALTER TABLE "participant_reminders" DROP CONSTRAINT "participant_reminders_status_check";
  END IF;

  ALTER TABLE "participant_reminders"
    ADD CONSTRAINT "participant_reminders_status_check"
    CHECK ("status" IN ('draft', 'scheduled', 'sending', 'sent', 'cancelled', 'failed'));

  IF EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'participant_reminder_sends_status_check'
      AND table_name = 'participant_reminder_sends'
  ) THEN
    ALTER TABLE "participant_reminder_sends" DROP CONSTRAINT "participant_reminder_sends_status_check";
  END IF;

  ALTER TABLE "participant_reminder_sends"
    ADD CONSTRAINT "participant_reminder_sends_status_check"
    CHECK ("status" IN ('queued', 'pending', 'sent', 'failed', 'cancelled'));
END $$;

ALTER TABLE "participant_reminder_sends" ALTER COLUMN "status" SET DEFAULT 'queued';
