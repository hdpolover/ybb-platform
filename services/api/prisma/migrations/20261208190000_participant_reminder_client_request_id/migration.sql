-- Migration: participant_reminder_client_request_id
-- Created: 2026-12-08
-- Idempotency key for creating an email: a retried POST returns the saved row instead of a second one.
-- Idempotent: safe to replay.
ALTER TABLE "participant_reminders" ADD COLUMN IF NOT EXISTS "client_request_id" UUID;
CREATE UNIQUE INDEX IF NOT EXISTS "participant_reminders_client_request_id_key" ON "participant_reminders"("client_request_id");
