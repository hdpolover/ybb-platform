// src/modules/reminders/application/services/participant-reminder-dispatch.service.ts
import { createHash } from 'crypto';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { CronLockService } from '@shared/infrastructure/database/cron-lock.service';
import { RabbitMQProducerService } from '@shared/infrastructure/rabbitmq/rabbitmq-producer.service';
import { buildParticipantPaymentsUrl } from '@modules/payments/application/utils/participant-dashboard-url.util';
import { ApplicationFilters } from '@modules/applications/infrastructure/persistence/application-filters';
import { SUPPORT_EMAIL } from '../../../../common/constants';
import { ParticipantReminderDispatchPayload } from '../../../../common/types/events';
import { ParticipantReminderRepository } from '../../infrastructure/persistence/participant-reminder.repository';
import { ParticipantReminderSendRepository } from '../../infrastructure/persistence/participant-reminder-send.repository';
import { DRIP_BATCH_SIZE, REMINDER_STATUS } from '../../reminder.constants';
import { ParticipantEmailAudienceService } from './participant-email-audience.service';
import { assertFundingFilterAllowed } from './funding-embargo';
import { evaluateClaimRules, isDeliveryFailing } from './reminder-claim-rules';

/** Belt on the braces: no single tick can claim or drip an unbounded number of emails. */
const MAX_REMINDERS_PER_TICK = 20;

const PROGRAM_SELECT = {
  name: true,
  brandId: true,
  contactEmail: true,
  fundingResultsAnnouncedAt: true,
  brand: {
    select: {
      name: true,
      websiteUrl: true,
      landingUrl: true,
      primaryColor: true,
      logoUrl: true,
      settings: { select: { supportEmail: true } },
    },
  },
} as const;

const DRIP_TX_TIMEOUT_MS = 30_000;
const TX_MAX_WAIT_MS = 10_000;
// Shorter than the tx, so a broker outage fails inside it instead of publishing after a rollback.
const PUBLISH_TIMEOUT_MS = 10_000;
const PREPARE_FAILED = 'Could not prepare the recipients, please reschedule';
const DELIVERY_FAILING = 'Most sends are failing, check email delivery and reschedule';

/**
 * Stable identity of one drip batch: the same reminder and the same people in
 * the same order, nothing else. services/notification dedupes on the AMQP
 * messageId, so a republished batch (crash before markPublished) is recognised
 * even if the name, reply-to or brand text changed in between.
 */
export function buildBatchMessageId(reminderId: string, participantIds: string[]): string {
  const digest = createHash('sha256').update(participantIds.join(',')).digest('hex');
  return `participant-reminder:${reminderId}:${digest}`;
}

/**
 * Sends participant emails that an admin scheduled. Each minute, under one
 * cron lock, a tick does two things in order.
 *
 * 1. Claim. Every due `scheduled` email is claimed with one atomic
 *    `UPDATE ... WHERE status = 'scheduled'`, so of any number of concurrent
 *    dispatchers exactly one wins. The winner resolves the audience and checks
 *    the rules (FF embargo, 20000 cap, growth hold since confirmedCount). A
 *    rule failure ends the email as `failed` with the reason (scheduled →
 *    sending → failed in one step). Otherwise ONE transaction writes a `queued`
 *    send row per recipient and sets audienceCount (see queueAudience); the
 *    email stays `sending`. An empty audience goes straight to `sent` with 0.
 * 2. Drip. At most DRIP_BATCH_SIZE recipients are published per tick across ALL
 *    sending emails, shared fairly (see dispatchDue): each takes an even share of
 *    the remaining budget, newest first, so the oldest gets the leftovers and a
 *    bulk send cannot hold up a small one. Per email the batch runs in a transaction that locks the reminder row and
 *    proceeds only if it is still `sending` (a cancel waits for the lock):
 *    first stop the email if most resolved sends failed (SES-outage breaker:
 *    >= 100 resolved and > 50% failed), else take queued rows, drop and cancel
 *    people deactivated since queuing, publish, flip them queued → pending. A crash between the
 *    last two republishes the batch (same messageId if the same people; notification
 *    dedupes on it, and per reminder and person even if the take size changed); a failed publish leaves the rows queued for the next tick.
 *    With no queued rows left the email becomes `sent` with the count of
 *    non-cancelled rows, or `failed` if audienceCount was never set (queuing
 *    did not complete). Cancelling a `sending` email cancels the remaining
 *    queued rows; rows already `pending` are out and stay as they are.
 *
 * A claimed email is never re-claimed (only `scheduled` is), but unlike the old
 * single-shot send it does resume: its queued rows are the durable to-do list.
 *
 * HTTP-app-only: RemindersModule is imported only by the root AppModule, never
 * by the RMQ consumer bootstrap modules, so @Cron registers exactly once.
 */
@Injectable()
export class ParticipantReminderDispatchService {
  private readonly logger = new Logger(ParticipantReminderDispatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly reminderRepo: ParticipantReminderRepository,
    private readonly sendRepo: ParticipantReminderSendRepository,
    private readonly audience: ParticipantEmailAudienceService,
    private readonly rabbitmqProducer: RabbitMQProducerService,
    private readonly cronLock: CronLockService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async runScheduledDispatch(): Promise<void> {
    await this.cronLock.runExclusive('participant-reminder-dispatch', async () => {
      try {
        await this.dispatchDue();
      } catch (error) {
        this.logger.error(`[participant-reminder] scheduled dispatch failed: ${toErrorMessage(error)}`);
      }
    });
  }

  async dispatchDue(now: Date = new Date()): Promise<void> {
    // Sequential and individually guarded: one email that blows up must not
    // cost every other email in the same minute.
    for (const id of await this.reminderRepo.findDueIds(now, MAX_REMINDERS_PER_TICK)) {
      await this.guarded('claim', id, () => this.claimAndQueue(id, now));
    }
    // Fair share: walk the sending emails newest first; each takes an even share
    // of what is left of the tick budget, so the oldest, which goes last, gets
    // whatever the others did not need. A small email always gets >= its share
    // (budget / emails) at once and cannot starve behind a big, older one.
    // Take sizes vary, so a retried take may be a different batch: that is safe
    // because notification dedupes each recipient per reminder, not per batch.
    const tick = { published: 0 };
    // ponytail: only the 20 oldest sending emails drip; a 21st waits for one to finish.
    const ids = await this.reminderRepo.findSendingIds(MAX_REMINDERS_PER_TICK); // oldest first
    for (let i = ids.length - 1; i >= 0; i -= 1) {
      const take = Math.ceil((DRIP_BATCH_SIZE - tick.published) / (i + 1));
      if (take <= 0) break;
      await this.guarded('drip', ids[i], () => this.dripBatch(ids[i], take, tick));
    }
  }

  private async guarded(step: string, id: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.logger.error(`[participant-reminder] ${step} failed reminder=${id}: ${toErrorMessage(error)}`);
    }
  }

  private async claimAndQueue(id: string, now: Date): Promise<void> {
    const reminder = await this.reminderRepo.claimForSending(id);
    if (!reminder) return; // cancelled a moment ago, or another dispatcher won: both correct.

    try {
      const program = await this.prisma.program.findUnique({
        where: { id: reminder.programId },
        select: PROGRAM_SELECT,
      });
      if (!program) return await this.reminderRepo.markFailed(id, 'Program not found');

      const filters = (reminder.filters ?? {}) as ApplicationFilters;
      try {
        assertFundingFilterAllowed(filters, program.fundingResultsAnnouncedAt, now);
      } catch (error) {
        if (!(error instanceof BadRequestException)) throw error;
        return await this.reminderRepo.markFailed(id, error.message);
      }

      const recipients = await this.audience.findRecipients(reminder.programId, filters);
      const failure = evaluateClaimRules(recipients.length, reminder.confirmedCount);
      if (failure) {
        this.logger.warn(`[participant-reminder] reminder=${id} failed at claim: ${failure}`);
        return await this.reminderRepo.markFailed(id, failure);
      }
      if (recipients.length === 0) return await this.reminderRepo.markSent(id, 0);

      await this.sendRepo.queueAudience(id, reminder.programId, recipients);
    } catch (error) {
      // Claimed but never queued: close it out rather than leave a `sending` email that drips nothing.
      this.logger.error(`[participant-reminder] claim of reminder=${id} failed: ${toErrorMessage(error)}`);
      await this.reminderRepo.markFailed(id, PREPARE_FAILED);
    }
  }

  /** Publishes up to `limit` of an email's queued rows; counts them against the tick as soon as they are emitted. */
  private async dripBatch(id: string, limit: number, tick: { published: number }): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        const [locked] = await tx.$queryRaw<Array<{ status: string }>>`
          SELECT status FROM participant_reminders WHERE id = ${id}::uuid FOR UPDATE`;
        if (locked?.status !== REMINDER_STATUS.SENDING) return; // cancelled while we waited

        const reminder = await this.reminderRepo.findById(id, tx);
        if (!reminder) return;

        // SES-outage breaker: don't keep burning the audience into a provider that is rejecting it.
        const { sent, failed } = await this.sendRepo.countResolved(id, tx);
        if (isDeliveryFailing(sent, failed)) {
          this.logger.warn(`[participant-reminder] reminder=${id} stopped: ${failed} of ${sent + failed} sends failed`);
          await this.reminderRepo.markFailed(id, DELIVERY_FAILING, tx);
          await this.sendRepo.cancelQueued(id, tx);
          return;
        }

        const { participantIds, recipients } = await this.sendRepo.takeQueued(id, limit, tx);
        if (participantIds.length === 0) {
          if (reminder.audienceCount === null) {
            await this.reminderRepo.markFailed(id, PREPARE_FAILED, tx);
          } else {
            await this.reminderRepo.markSent(id, await this.sendRepo.countNonCancelled(id, tx), tx);
          }
          return;
        }

        // Everyone in the batch was deactivated since queuing (takeQueued cancelled them): nothing to publish.
        if (recipients.length === 0) return;

        const program = await this.prisma.program.findUnique({
          where: { id: reminder.programId },
          select: PROGRAM_SELECT,
        });
        if (!program) {
          await this.reminderRepo.markFailed(id, 'Program not found', tx);
          await this.sendRepo.cancelQueued(id, tx);
          return;
        }

        const payload: ParticipantReminderDispatchPayload = {
          reminderId: id,
          programId: reminder.programId,
          programName: program.name,
          brandId: program.brandId,
          subject: reminder.subject,
          body: reminder.body,
          bodyFormat: 'html',
          paymentsUrl: buildParticipantPaymentsUrl(program.brand),
          replyTo: firstNonBlank(program.brand?.settings?.supportEmail, program.contactEmail) ?? SUPPORT_EMAIL,
          allowFallback: false,
          footerReason: `You're receiving this because you registered for ${program.name}.`,
          recipients,
          brand: program.brand
            ? {
                name: program.brand.name,
                websiteUrl: program.brand.websiteUrl,
                primaryColor: program.brand.primaryColor,
                logoUrl: program.brand.logoUrl,
              }
            : null,
        };

        // A publish failure throws, rolling back: rows stay queued and the next tick retries the same batch.
        await this.rabbitmqProducer.emit('reminder.participant.dispatch', payload, {
          messageId: buildBatchMessageId(id, participantIds),
          timeout: PUBLISH_TIMEOUT_MS,
        });
        tick.published += recipients.length;
        await this.sendRepo.markPublished(id, recipients.map((recipient) => recipient.participantId), tx);
      },
      { timeout: DRIP_TX_TIMEOUT_MS, maxWait: TX_MAX_WAIT_MS },
    );
  }
}

function firstNonBlank(...values: Array<string | null | undefined>): string | undefined {
  return values.map((value) => value?.trim()).find((value): value is string => !!value);
}

function toErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.length > 1000 ? raw.slice(0, 1000) : raw;
}
