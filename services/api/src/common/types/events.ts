/**
 * Shared type for RabbitMQ event payloads.
 *
 * T defaults to Record<string, unknown> for generic wildcard handlers.
 * Specific handlers should narrow T to the exact payload shape.
 */
export interface RmqEventPayload<T = Record<string, unknown>> {
  event?: string;
  timestamp?: string;
  data?: T;
  [key: string]: unknown;
}

export interface PaymentSucceededPayload {
  intent_id?: string;
  transaction_id?: string;
  amount?: number;
  currency?: string;
  user_id?: string;
  reference_type?: string;
  reference_id?: string;
}

export interface UserRegisteredPayload {
  user_id?: string;
  email?: string;
  brand_id?: string;
}

export interface LoaBatchReleasedRecipient {
  // Correlation key for the per-recipient send log: services/notification
  // echoes this back on loa.batch.send_result so the API can match an
  // outcome to the row it wrote at release time without trusting the email
  // address (which the user can change between release and delivery).
  participantId: string;
  userId: string;
  email: string;
  fullName: string;
}

// Batch-level, not per-recipient: one release batch belongs to exactly one
// program, which belongs to exactly one brand, so there's nothing to
// disambiguate per recipient.
export interface LoaBatchReleasedBrand {
  name: string | null;
  websiteUrl: string | null;
}

export interface LoaBatchReleasedPayload {
  batchId: string;
  programId: string;
  programName: string;
  batchName: string;
  recipients: LoaBatchReleasedRecipient[];
  brand: LoaBatchReleasedBrand | null;
}

// ─── loa.batch.send_result ────────────────────────────────────────────────────
// Emitted by services/notification after it has attempted the LOA-ready email
// for every recipient in one loa.batch.released message, and consumed by the
// API's LoaSendResultsController.
//
// It reports outcomes rather than writing them directly because
// services/notification has no database access at all (no Prisma or pg
// dependency in its package.json) — it only sends email. Bolting a second
// Prisma client onto it would create a second writer to the API's database;
// this keeps the API the single owner of its own schema, mirroring how
// in-app notifications are already written API-side in
// ReleaseLoaBatchHandler.createInAppNotifications.

export interface LoaBatchSendResult {
  participantId: string;
  // Present on success when the provider returned one (Resend `data.id`,
  // nodemailer `messageId`); null when the transport reported no id.
  providerMessageId: string | null;
  // Null on success. Truncated by the emitter — see MAX_SEND_ERROR_LENGTH.
  error: string | null;
}

export interface LoaBatchSendResultsPayload {
  batchId: string;
  programId: string;
  results: LoaBatchSendResult[];
}

// ─── reminder.participant.dispatch ────────────────────────────────────────────
// Emitted by ParticipantReminderDispatchService when a scheduled participant
// reminder reaches its send time, and consumed by services/notification's
// handleParticipantReminderDispatch.
//
// One message carries one drip batch of the audience. Subject and
// body travel as templates rather than pre-rendered per recipient: a
// two-paragraph body times a few thousand recipients would otherwise put
// megabytes on the wire for no gain. services/notification substitutes
// {{participant_name}} / {{program_name}} per recipient using its mirror of
// reminder-message-tokens.util.ts.

export interface ParticipantReminderRecipient {
  // Correlation key for the per-recipient send log: services/notification
  // echoes this back on reminder.participant.send_result so the API can match
  // an outcome to the row it wrote at dispatch time without trusting the email
  // address (which the user can change between dispatch and delivery).
  participantId: string;
  userId: string;
  email: string;
  fullName: string;
}

// Batch-level, not per-recipient: one reminder belongs to exactly one program,
// which belongs to exactly one brand.
export interface ParticipantReminderBrand {
  name: string | null;
  websiteUrl: string | null;
  primaryColor: string | null;
  logoUrl: string | null;
}

export interface ParticipantReminderDispatchPayload {
  reminderId: string;
  programId: string;
  programName: string;
  brandId: string | null;
  /** Token template, not yet substituted. */
  subject: string;
  /** Sanitised HTML token template, not yet substituted. */
  body: string;
  bodyFormat: 'html';
  /** Deep link to the participant's payments page; '' when unresolvable. */
  paymentsUrl: string;
  /** brand settings supportEmail, else program contactEmail, else SUPPORT_EMAIL. */
  replyTo: string;
  /** Participant mail goes through SES only: a Resend fallback would bypass the sending-domain controls. */
  allowFallback: false;
  footerReason: string;
  /** One drip batch (at most DRIP_BATCH_SIZE), not the whole audience. */
  recipients: ParticipantReminderRecipient[];
  brand: ParticipantReminderBrand | null;
}

// ─── reminder.participant.send_result ─────────────────────────────────────────
// Emitted by services/notification after it has attempted the reminder email
// for every recipient in one dispatch message, and consumed by the API's
// ReminderSendResultsController. Same rationale as loa.batch.send_result:
// services/notification has no database access at all, so it reports outcomes
// rather than writing them, and the API stays the single writer to its schema.

export interface ParticipantReminderSendResult {
  participantId: string;
  // Present on success when the provider returned one (Resend `data.id`,
  // nodemailer `messageId`); null when the transport reported no id.
  providerMessageId: string | null;
  // Null on success. Truncated by the emitter — see MAX_SEND_ERROR_LENGTH.
  error: string | null;
}

export interface ParticipantReminderSendResultsPayload {
  reminderId: string;
  programId: string;
  results: ParticipantReminderSendResult[];
}
