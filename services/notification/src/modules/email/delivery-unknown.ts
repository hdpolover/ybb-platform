// services/notification/src/modules/email/delivery-unknown.ts
import { PassThrough } from 'stream';
import type { Transporter } from 'nodemailer';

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

/** Set per send by trackBodyHandoff(): the whole body has been handed to the SMTP connection. */
/** Undefined = no probe was installed, so the phase is unknown. */
export type BodyProbe = { bodySent?: boolean };

/**
 * Makes sendMail({ deliveryProbe }) report whether the message body was fully
 * handed to the connection. nodemailer only starts reading the body after the
 * server's 354 reply to DATA (smtp-connection `send()`), and a server cannot
 * accept a message whose terminator it never got, so a drop with
 * bodySent === false is a clear failure.
 */
export function trackBodyHandoff(transporter: Transporter): void {
  transporter.use('stream', (mail, done) => {
    const probe = (mail.data as { deliveryProbe?: BodyProbe }).deliveryProbe;
    if (probe) {
      // Set now, not when the body stream is created: a drop during connect/EHLO/AUTH never creates it.
      probe.bodySent = false;
      // (nodemailer accepts a factory here; its typings only list a stream.)
      // A function transform runs per createReadStream, so a pool requeue starts clean.
      (mail.message as unknown as { transform(make: () => PassThrough): void }).transform(() => {
        probe.bodySent = false;
        return new PassThrough().once('finish', () => {
          probe.bodySent = true;
        });
      });
    }
    done();
  });
}

/**
 * True when an SMTP error means the message body may already have been accepted:
 * the session broke (socket timeout, drop, reset) with no server reply to blame,
 * after the body was handed over. Rejections (a reply code), auth, TLS, DNS and
 * connect errors, and drops before the body started, are clear failures.
 * `error.bodySent` is copied from the probe by the sender.
 * ponytail: nodemailer tags every timeout and drop `command: 'CONN'` whatever phase the
 * session was in, so without the probe (bodySent undefined) a break during EHLO/MAIL/RCPT
 * is also treated as unknown. The probe fires at the end of the body, so a break between
 * the body ending and the server's 250 is the only window left, and it is truly ambiguous.
 */
export function isDeliveryUnknown(error: unknown): boolean {
  const e = error as {
    code?: string;
    command?: string;
    responseCode?: number;
    syscall?: string;
    message?: string;
    bodySent?: boolean;
  } | null;
  if (!e || e.command !== 'CONN' || e.responseCode) return false;
  if (e.bodySent === false) return false;
  if (!['ETIMEDOUT', 'ECONNECTION', 'ESOCKET'].includes(e.code ?? '')) return false;
  // A failed connect() carries the original socket error's syscall.
  return e.syscall !== 'connect' && !PRE_SESSION_MESSAGES.has(e.message ?? '');
}
