// services/notification/src/modules/email/delivery-unknown.ts
import type { Readable } from 'stream';
import type { SendMailOptions, Transporter } from 'nodemailer';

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
const PRE_SESSION_MESSAGES = new Set([
  'Connection timeout',
  'Greeting never received',
]);

/** Set per send by trackBodyHandoff(). Undefined = no probe was installed, so the phase is unknown. */
export type BodyProbe = { bodySent?: boolean };

/**
 * Makes every sendMail() on `transporter` copy `bodySent` onto the error it
 * throws: false = the SMTP connection never finished reading the message body
 * (so the server cannot have accepted it), true = it did. nodemailer pipes the
 * final message stream to the socket only after the server's 354 reply to DATA,
 * and that stream ends once the connection has read all of it, so a processFunc
 * 'end' marks the hand-over. (A 'finish' on a transform fires while the body is
 * still being generated, before MAIL FROM on a pooled connection.)
 * ponytail: if DKIM signing is ever enabled on this transporter, its processFunc
 * runs after ours and buffers the whole message, so 'end' fires early again: that
 * reads as unknown (safe side) but the precision is gone.
 */
export function trackBodyHandoff<T extends Transporter>(transporter: T): T {
  transporter.use('stream', (mail, done) => {
    const probe = (mail.data as { deliveryProbe?: BodyProbe }).deliveryProbe;
    if (probe) {
      // Set now: a drop during connect/EHLO/AUTH never creates the body stream.
      probe.bodySent = false;
      // Not in @types/nodemailer.
      (
        mail.message as unknown as {
          processFunc(fn: (input: Readable) => Readable): void;
        }
      ).processFunc((input) => {
        probe.bodySent = false; // per createReadStream, so a requeue starts clean
        input.once('end', () => {
          probe.bodySent = true;
        });
        return input;
      });
    }
    done();
  });

  const sendMail = transporter.sendMail.bind(transporter);
  transporter.sendMail = (async (options: Record<string, unknown>) => {
    const deliveryProbe: BodyProbe = {};
    try {
      return await sendMail({ ...options, deliveryProbe } as SendMailOptions);
    } catch (error) {
      if (error && typeof error === 'object') {
        (error as { bodySent?: boolean }).bodySent = deliveryProbe.bodySent;
      }
      throw error;
    }
  }) as typeof transporter.sendMail;
  return transporter;
}

/** For `.catch()`: turns an ambiguous SMTP outcome into DeliveryUnknownError, rethrows anything else. */
export function asDeliveryUnknown(error: unknown): never {
  throw isDeliveryUnknown(error) ? new DeliveryUnknownError() : error;
}

/**
 * True when an SMTP error means the message body may already have been accepted:
 * the session broke (socket timeout, drop, reset) with no server reply to blame,
 * after the body was handed over. Rejections (a reply code), auth, TLS, DNS and
 * connect errors, and drops before the body started, are clear failures.
 * `error.bodySent` is copied from the probe by the sender.
 * ponytail: nodemailer tags every timeout and drop `command: 'CONN'` whatever phase the
 * session was in, so without the probe (bodySent undefined: dev Ethereal transport, mocks)
 * a break during EHLO/MAIL/RCPT is also treated as unknown, which skips that person on
 * reschedule although nothing was sent.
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
  if (!['ETIMEDOUT', 'ECONNECTION', 'ESOCKET'].includes(e.code ?? ''))
    return false;
  // A failed connect() carries the original socket error's syscall.
  return e.syscall !== 'connect' && !PRE_SESSION_MESSAGES.has(e.message ?? '');
}
