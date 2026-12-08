// src/modules/reminders/reminder.constants.ts

/**
 * Lifecycle of a reminder record. Every transition is performed as a
 * conditional updateMany guarded on the current status, so the database — not
 * timing — is what makes dispatch at-most-once.
 */
export const REMINDER_STATUS = {
  DRAFT: 'draft',
  SCHEDULED: 'scheduled',
  SENDING: 'sending',
  SENT: 'sent',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
} as const;

export type ReminderStatus = (typeof REMINDER_STATUS)[keyof typeof REMINDER_STATUS];

export const REMINDER_STATUS_VALUES: readonly string[] = Object.values(REMINDER_STATUS);

/** Statuses an admin may still edit or cancel. A failed email is editable so it can be rescheduled. */
export const REMINDER_EDITABLE_STATUSES: readonly ReminderStatus[] = [
  REMINDER_STATUS.DRAFT,
  REMINDER_STATUS.SCHEDULED,
  REMINDER_STATUS.FAILED,
];

export const REMINDER_SEND_STATUS = {
  QUEUED: 'queued',
  PENDING: 'pending',
  SENT: 'sent',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
} as const;

export const REMINDER_SEND_STATUS_VALUES: readonly string[] = Object.values(REMINDER_SEND_STATUS);

export type ReminderSendStatus =
  (typeof REMINDER_SEND_STATUS)[keyof typeof REMINDER_SEND_STATUS];

// error_message is TEXT, but an unbounded provider stack trace in an audit row
// helps nobody and bloats the read endpoint's payload. Mirrors
// MAX_SEND_ERROR_LENGTH in loa-batch-recipient-send.repository.ts.
export const MAX_REMINDER_SEND_ERROR_LENGTH = 500;

export function truncateReminderSendError(error: string): string {
  return error.length > MAX_REMINDER_SEND_ERROR_LENGTH
    ? `${error.slice(0, MAX_REMINDER_SEND_ERROR_LENGTH - 1)}…`
    : error;
}

/**
 * The audience preview rides along with the admin screen on every load, so the
 * list it returns is capped for payload size; the count returned beside it is
 * the true total. Same treatment as UNCOVERED_PARTICIPANT_LIST_LIMIT.
 */
export const REMINDER_AUDIENCE_PREVIEW_LIMIT = 200;

/** Defaults/caps for GET :programId/reminders pagination. */
export const REMINDER_LIST_DEFAULT_LIMIT = 20;
export const REMINDER_LIST_MAX_LIMIT = 100;
/** GET :programId/reminders/:id/recipients (the delivery log); same max as the list. */
export const REMINDER_RECIPIENTS_DEFAULT_LIMIT = 50;

/** Hard cap on recipients per email; larger audiences must be narrowed by filters. */
export const MAX_EMAIL_RECIPIENTS = 20000;
/** Audiences strictly larger than this (count > threshold) need an explicit acknowledgement to send. */
export const LARGE_AUDIENCE_THRESHOLD = 1000;
/** Recipients released to the notification queue per drip tick. */
export const DRIP_BATCH_SIZE = 200;
/** SES-outage breaker: stop an email once this many sends have resolved and more than the ratio failed. */
export const FAILURE_BREAKER_MIN_RESOLVED = 100;
export const FAILURE_BREAKER_RATIO = 0.5;
export const MAX_EMAIL_BODY_LENGTH = 200000;
/** Live audience may exceed the confirmed count by this much before dispatch is held. */
export const GROWTH_HOLD_MIN_INCREASE = 100;
