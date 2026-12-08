// src/modules/reminders/application/services/participant-reminder-dispatch.service.ts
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
import { DRIP_BATCH_SIZE } from '../../reminder.constants';
import { ParticipantEmailAudienceService } from './participant-email-audience.service';
import { assertFundingFilterAllowed } from './funding-embargo';
import { evaluateClaimRules } from './reminder-claim-rules';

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
      settings: { select: { supportEmail: true } },
    },
  },
} as const;

/**
 * Sends participant emails that an admin scheduled. Each minute, under one
 * cron lock, a tick does two things in order.
 *
 * 1. Claim. Every due `scheduled` email is claimed with one atomic
 *    `UPDATE ... WHERE status = 'scheduled'`, so of any number of concurrent
 *    dispatchers exactly one wins. The winner resolves the audience and checks
 *    the rules (FF embargo, 20000 cap, growth hold since confirmedCount). A
 *    rule failure ends the email as `failed` with the reason (scheduled →
 *    sending → failed in one step); otherwise one `queued` send row per
 *    recipient is written and the email stays `sending`. An empty audience goes
 *    straight to `sent` with 0.
 * 2. Drip. Every `sending` email releases one batch of at most DRIP_BATCH_SIZE
 *    queued rows: publish, then flip those rows queued → pending. Crash between
 *    the two and the next tick republishes the same batch (notification dedupes
 *    on the payload); a failed publish leaves the rows queued for the next tick.
 *    When no queued rows are left the email becomes `sent` with the count of
 *    non-cancelled rows. Cancelling a `sending` email cancels the remaining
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
    for (const id of await this.reminderRepo.findSendingIds(MAX_REMINDERS_PER_TICK)) {
      await this.guarded('drip', id, () => this.dripBatch(id));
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

      await this.sendRepo.insertQueued(id, reminder.programId, recipients);
    } catch (error) {
      // Claimed but never queued: close it out rather than leave a `sending` email that drips nothing.
      this.logger.error(`[participant-reminder] claim of reminder=${id} failed: ${toErrorMessage(error)}`);
      await this.reminderRepo.markFailed(id, 'Could not prepare the recipients, please reschedule');
    }
  }

  private async dripBatch(id: string): Promise<void> {
    const reminder = await this.reminderRepo.findById(id);
    if (!reminder) return;

    const batch = await this.sendRepo.takeQueued(id, DRIP_BATCH_SIZE);
    if (batch.length === 0) {
      await this.reminderRepo.markSent(id, await this.sendRepo.countNonCancelled(id));
      return;
    }

    const program = await this.prisma.program.findUnique({
      where: { id: reminder.programId },
      select: PROGRAM_SELECT,
    });
    if (!program) throw new Error('Program not found');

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
      recipients: batch,
      brand: program.brand ? { name: program.brand.name, websiteUrl: program.brand.websiteUrl } : null,
    };

    // A publish failure leaves the rows queued: next tick retries the same batch.
    await this.rabbitmqProducer.emit('reminder.participant.dispatch', payload);
    await this.sendRepo.markPublished(id, batch.map((recipient) => recipient.participantId));
  }
}

function firstNonBlank(...values: Array<string | null | undefined>): string | undefined {
  return values.map((value) => value?.trim()).find((value): value is string => !!value);
}

function toErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.length > 1000 ? raw.slice(0, 1000) : raw;
}
