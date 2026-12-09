// services/notification/src/modules/events/recipient-claims.ts
import { randomUUID } from 'crypto';

export interface RedisSetClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<'OK' | null>;
  set(
    key: string,
    value: string,
    mode: 'EX',
    seconds: number,
    condition: 'NX',
  ): Promise<'OK' | null>;
  del(key: string): Promise<number>;
  disconnect(): void;
}

/** Outcome of claiming one recipient of a fan-out batch; see RecipientClaims.claim(). */
export type RecipientClaim =
  | { state: 'claimed' }
  | { state: 'sent'; providerMessageId: string | null }
  | { state: 'unknown' }
  | { state: 'in_progress' };

const RECIPIENT_PROCESSING_PREFIX = 'processing:';
const RECIPIENT_SENT_PREFIX = 'sent:';
// The mail server may have accepted the message but we never read its reply.
const RECIPIENT_UNKNOWN_VALUE = 'unknown';

/** Shortens a key for log lines (same shape as abbreviateDedupeKey). */
const shortKey = (key: string) => (key.length <= 12 ? key : `...${key.slice(-12)}`);

type Deps = {
  client: () => RedisSetClient | undefined;
  isEnabled: boolean;
  ttlSeconds: number;
  /** Circuit-breaking logger: one line per cooldown, not one per recipient. */
  logFailure: (message: string, error: unknown) => void;
};

/**
 * Per-recipient send-once records of a fan-out batch, in Redis. Split out of
 * NotificationIdempotencyService by concern (the service keeps the per-event keys).
 */
export class RecipientClaims {
  /** Tells "this process is sending" from "a dead process was sending" in recipient claims. */
  private readonly instanceId = randomUUID();
  /**
   * Recipient keys this process is sending right now. Our own marker in Redis
   * only blocks while the key is in here: a marker that outlived its send (the
   * release after a failed send failed too) is stale, not in flight.
   */
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: Deps) {}

  /**
   * Claims one recipient of a fan-out batch so a reprocessed message resumes
   * instead of re-mailing. A claim left by another instance means that process
   * died mid-send, so it is taken over (the email may then go out twice, the
   * same trade as claimRedelivery). Every failure mode falls back to 'claimed':
   * a duplicate beats a silent drop.
   * ponytail: "another instance" is read as "dead", which holds while exactly
   * one notification process consumes the queue. With two live ones they would
   * take each other's recipients over and mail a batch twice; make the
   * takeover a compare-and-set (Lua) before running a second replica.
   */
  async claim(key: string): Promise<RecipientClaim> {
    const redis = this.deps.client();
    if (!this.deps.isEnabled || !redis) return { state: 'claimed' };
    const mine = `${RECIPIENT_PROCESSING_PREFIX}${this.instanceId}`;
    try {
      const setResult = await redis.set(key, mine, 'EX', this.deps.ttlSeconds, 'NX');
      if (setResult === 'OK') return this.claimed(key);

      const existing = await redis.get(key);
      if (existing === null) {
        // Expired or released between the two calls; whoever wins the retry sends.
        const retried = await redis.set(key, mine, 'EX', this.deps.ttlSeconds, 'NX');
        return retried === 'OK' ? this.claimed(key) : { state: 'in_progress' };
      }
      if (existing.startsWith(RECIPIENT_SENT_PREFIX)) {
        return {
          state: 'sent',
          providerMessageId: existing.slice(RECIPIENT_SENT_PREFIX.length) || null,
        };
      }
      if (existing === RECIPIENT_UNKNOWN_VALUE) return { state: 'unknown' };
      if (existing === mine && this.inFlight.has(key)) {
        return { state: 'in_progress' };
      }

      // Another instance's marker (it died), or ours left behind by a failed release.
      await redis.set(key, mine, 'EX', this.deps.ttlSeconds);
      return this.claimed(key);
    } catch (error) {
      this.deps.logFailure(
        `Failed to claim recipient ${shortKey(key)}; sending in fallback mode`,
        error,
      );
      // The NX may have landed with its reply lost: that marker is ours and live.
      return this.claimed(key);
    }
  }

  private claimed(key: string): RecipientClaim {
    this.inFlight.add(key);
    return { state: 'claimed' };
  }

  /** The recipient's send ended and its marker was deleted (or tried to be): no longer in flight. */
  forget(key: string): void {
    this.inFlight.delete(key);
  }

  /**
   * Records a send whose outcome we could not read. The key stays, so a
   * reprocessed batch or a rescheduled email skips the recipient (reported
   * failed again, never sent) instead of mailing them twice. Never throws.
   */
  async markUnknown(key: string): Promise<void> {
    await this.record(
      key,
      RECIPIENT_UNKNOWN_VALUE,
      `Failed to record unknown-outcome recipient ${shortKey(key)}; a rescheduled email may mail them again`,
    );
  }

  /** Records a delivered email. Never throws: the email is out, so a Redis failure here is not a send failure. */
  async markSent(key: string, providerMessageId: string | null): Promise<void> {
    await this.record(
      key,
      `${RECIPIENT_SENT_PREFIX}${providerMessageId ?? ''}`,
      `Failed to record sent recipient ${shortKey(key)}; a reprocessed batch may mail them again`,
    );
  }

  private async record(key: string, value: string, failureMessage: string): Promise<void> {
    const redis = this.deps.client();
    if (!redis) return;
    try {
      await redis.set(key, value, 'EX', this.deps.ttlSeconds);
      // Not cleared when the write fails: the mail may be out, so the lingering
      // processing marker must keep blocking a second send.
      this.inFlight.delete(key);
    } catch (error) {
      this.deps.logFailure(failureMessage, error);
    }
  }
}
