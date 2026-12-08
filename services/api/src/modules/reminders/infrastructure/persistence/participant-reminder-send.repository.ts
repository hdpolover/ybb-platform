// src/modules/reminders/infrastructure/persistence/participant-reminder-send.repository.ts
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { PrismaReadService } from '@shared/infrastructure/prisma/prisma-read.service';
import { readPersonalDataField } from '@modules/portal/application/services/loa-render-data.service';
import { ParticipantReminderRecipient } from '../../../../common/types/events';
import {
  REMINDER_SEND_STATUS,
  REMINDER_STATUS,
  truncateReminderSendError,
} from '../../reminder.constants';

// Rows per createMany: 5 columns x 5000 stays well under Postgres' 65535 bind limit.
const INSERT_CHUNK_SIZE = 5000;
const QUEUE_TX_TIMEOUT_MS = 60_000;
const QUEUE_TX_MAX_WAIT_MS = 10_000;

export interface RecordReminderSendResultInput {
  reminderId: string;
  participantId: string;
  providerMessageId: string | null;
  error: string | null;
}

@Injectable()
export class ParticipantReminderSendRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly readPrisma: PrismaReadService,
  ) {}

  /**
   * Claim-time write, ONE transaction: drop leftover `queued` and `cancelled` rows from any
   * older failed claim (a cancel on the program-missing path leaves the latter, and a rescheduled
   * email must re-include those people), insert every recipient as `queued`, and set the email's
   * audienceCount. audienceCount is what tells the drip that queuing finished;
   * the write is guarded on `sending`, so an email cancelled meanwhile matches
   * nothing, we throw, and everything rolls back. A crash or a failing chunk
   * therefore leaves no stale rows that a rescheduled email could publish.
   *
   * `skipDuplicates` against the (reminder_id, participant_id) unique index.
   * Chunked so a 20k audience stays under Postgres' bind-parameter limit.
   */
  async queueAudience(
    reminderId: string,
    programId: string,
    recipients: ParticipantReminderRecipient[],
  ): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        await tx.participantReminderSend.deleteMany({
          where: { reminderId, status: { in: [REMINDER_SEND_STATUS.QUEUED, REMINDER_SEND_STATUS.CANCELLED] } },
        });
        for (let i = 0; i < recipients.length; i += INSERT_CHUNK_SIZE) {
          await tx.participantReminderSend.createMany({
            data: recipients.slice(i, i + INSERT_CHUNK_SIZE).map((recipient) => ({
              reminderId,
              programId,
              participantId: recipient.participantId,
              userId: recipient.userId,
              email: recipient.email,
              status: REMINDER_SEND_STATUS.QUEUED,
            })),
            skipDuplicates: true,
          });
        }
        const marked = await tx.participantReminder.updateMany({
          where: { id: reminderId, status: REMINDER_STATUS.SENDING },
          data: { audienceCount: recipients.length },
        });
        if (marked.count === 0) throw new Error('Email is no longer sending');
      },
      { timeout: QUEUE_TX_TIMEOUT_MS, maxWait: QUEUE_TX_MAX_WAIT_MS },
    );
  }

  /**
   * The next drip batch. Stable order and a fixed limit, and no rows are added
   * after the claim, so a retried take (commit failed after the publish) is the
   * identical set of rows. Only for an email still
   * `sending`: a cancelled email's rows are never handed out.
   */
  async takeQueued(
    reminderId: string,
    limit: number,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<ParticipantReminderRecipient[]> {
    const rows = await db.participantReminderSend.findMany({
      where: {
        reminderId,
        status: REMINDER_SEND_STATUS.QUEUED,
        reminder: { status: REMINDER_STATUS.SENDING },
      },
      select: { programId: true, participantId: true, userId: true, email: true },
      orderBy: { id: 'asc' },
      take: limit,
    });
    if (rows.length === 0) return [];

    // Send rows hold no name; resolve it the way the audience does (personal_data first).
    const applications = await this.readPrisma.participantApplication.findMany({
      where: {
        programId: rows[0].programId,
        deletedAt: null,
        participantId: { in: rows.map((row) => row.participantId) },
      },
      select: { participantId: true, personalData: true, participant: { select: { fullName: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const names = new Map<string, string>();
    for (const app of applications) {
      if (names.has(app.participantId)) continue;
      names.set(app.participantId, readPersonalDataField(app.personalData, 'full_name', app.participant.fullName));
    }

    return rows.map((row) => ({
      participantId: row.participantId,
      userId: row.userId,
      email: row.email,
      fullName: names.get(row.participantId) || 'Participant',
    }));
  }

  /** queued → pending once the batch is on the broker; guarded so a cancelled row stays cancelled. */
  async markPublished(
    reminderId: string,
    participantIds: string[],
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    await db.participantReminderSend.updateMany({
      where: { reminderId, participantId: { in: participantIds }, status: REMINDER_SEND_STATUS.QUEUED },
      data: { status: REMINDER_SEND_STATUS.PENDING },
    });
  }

  /** The email was cancelled mid-drip: unreleased rows are never sent. `pending` rows are already out. */
  async cancelQueued(reminderId: string, db: Prisma.TransactionClient = this.prisma): Promise<void> {
    await db.participantReminderSend.updateMany({
      where: { reminderId, status: REMINDER_SEND_STATUS.QUEUED },
      data: { status: REMINDER_SEND_STATUS.CANCELLED },
    });
  }

  /** What the finished email reports as its audience: everyone who was not cancelled. */
  async countNonCancelled(reminderId: string, db: Prisma.TransactionClient = this.prisma): Promise<number> {
    return db.participantReminderSend.count({
      where: { reminderId, status: { not: REMINDER_SEND_STATUS.CANCELLED } },
    });
  }

  /**
   * Applies one reported outcome, only to a `queued` or `pending` row (a result
   * can beat markPublished after a crash-republish): a late result must never
   * flip a cancelled, sent or failed row. `updateMany` (not
   * `update`) so a result for a participant with no pending row — a lost pending write, or a row deleted
   * with its reminder — is a silent no-op rather than a thrown P2025 that would
   * abort the rest of the reminder's results.
   */
  async recordResult(input: RecordReminderSendResultInput): Promise<void> {
    const succeeded = input.error === null;

    await this.prisma.participantReminderSend.updateMany({
      where: {
        reminderId: input.reminderId,
        participantId: input.participantId,
        status: { in: [REMINDER_SEND_STATUS.QUEUED, REMINDER_SEND_STATUS.PENDING] },
      },
      data: {
        status: succeeded ? REMINDER_SEND_STATUS.SENT : REMINDER_SEND_STATUS.FAILED,
        providerMessageId: input.providerMessageId,
        errorMessage: succeeded
          ? null
          : truncateReminderSendError(input.error ?? 'Unknown error'),
        sentAt: succeeded ? new Date() : null,
        attemptCount: { increment: 1 },
      },
    });
  }

  async findByReminder(reminderId: string) {
    return this.prisma.participantReminderSend.findMany({
      where: { reminderId },
      orderBy: [{ status: 'asc' }, { email: 'asc' }],
    });
  }

  /** Summary counts for a list of reminders, in one grouped query. */
  async summariseByReminderIds(reminderIds: string[]) {
    if (reminderIds.length === 0) return [];
    return this.prisma.participantReminderSend.groupBy({
      by: ['reminderId', 'status'],
      where: { reminderId: { in: reminderIds } },
      _count: { _all: true },
    });
  }
}
