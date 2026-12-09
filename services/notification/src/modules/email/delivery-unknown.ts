// services/notification/src/modules/email/delivery-unknown.ts

/** Reported to the admin's delivery log; the API stores it as the row's failure reason. */
export const DELIVERY_UNKNOWN_MESSAGE =
  'Delivery unknown (mail server timed out), not retried to avoid a duplicate';

/** The mail server may have accepted the message, but we never read its reply. */
export class DeliveryUnknownError extends Error {
  constructor() {
    super(DELIVERY_UNKNOWN_MESSAGE);
    this.name = 'DeliveryUnknownError';
  }
}

// nodemailer raises these before it has any session with the server.
const PRE_SESSION_MESSAGES = new Set(['Connection timeout', 'Greeting never received']);

/**
 * True when an SMTP error means the message body may already have been accepted:
 * the session broke (socket timeout, drop, reset) with no server reply to blame.
 * Rejections (a reply code), auth, TLS, DNS and connect errors are clear failures.
 * ponytail: nodemailer tags every timeout and drop `command: 'CONN'` whatever phase the
 * session was in, so a break during EHLO/MAIL/RCPT is also treated as unknown (that person
 * is skipped on reschedule although nothing was sent). Tighten only with per-message
 * phase tracking, e.g. via the transporter `logger` option.
 */
export function isDeliveryUnknown(error: unknown): boolean {
  const e = error as {
    code?: string;
    command?: string;
    responseCode?: number;
    syscall?: string;
    message?: string;
  } | null;
  if (!e || e.command !== 'CONN' || e.responseCode) return false;
  if (!['ETIMEDOUT', 'ECONNECTION', 'ESOCKET'].includes(e.code ?? '')) return false;
  // A failed connect() carries the original socket error's syscall.
  return e.syscall !== 'connect' && !PRE_SESSION_MESSAGES.has(e.message ?? '');
}
