// src/modules/reminders/infrastructure/persistence/participant-reminder.repository.ts
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ApplicationFilters } from '@modules/applications/infrastructure/persistence/application-filters';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import {
  REMINDER_EDITABLE_STATUSES,
  REMINDER_STATUS,
  ReminderStatus,
} from '../../reminder.constants';

export interface UpdateReminderData {
  filters?: ApplicationFilters;
  subject?: string;
  body?: string;
  scheduledAt?: Date | null;
  status?: ReminderStatus;
  confirmedCount?: number | null;
  failureReason?: string | null;
}

export interface CreateReminderData extends UpdateReminderData {
  programId: string;
  filters: ApplicationFilters;
  subject: string;
  body: string;
  scheduledAt: Date | null;
  status: ReminderStatus;
  createdBy: string;
  clientRequestId?: string;
}

export interface FindByProgramParams {
  page: number;
  limit: number;
  status?: string;
  search?: string;
}

@Injectable()
export class ParticipantReminderRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Paginated + filterable list for the admin screen. `search` is a plain
   * ILIKE on subject — there is no full-text index on this table and reminder
   * counts per program are small, so a substring scan is fine.
   */
  async findByProgram(programId: string, params: FindByProgramParams) {
    const where: Prisma.ParticipantReminderWhereInput = {
      programId,
      ...(params.status ? { status: params.status } : {}),
      ...(params.search ? { subject: { contains: params.search, mode: 'insensitive' } } : {}),
    };

    const [total, rows] = await Promise.all([
      this.prisma.participantReminder.count({ where }),
      this.prisma.participantReminder.findMany({
        where,
        orderBy: [{ scheduledAt: 'desc' }, { createdAt: 'desc' }],
        skip: (params.page - 1) * params.limit,
        take: params.limit,
      }),
    ]);

    return { rows, total };
  }

  async findById(id: string, db: Prisma.TransactionClient = this.prisma) {
    return db.participantReminder.findUnique({ where: { id } });
  }

  async findByClientRequestId(clientRequestId: string) {
    return this.prisma.participantReminder.findUnique({ where: { clientRequestId } });
  }

  /** created_by holds users.id (the JWT subject), so authors resolve through admins.user_id. One query for any number of rows. */
  async findAuthorNames(userIds: string[]): Promise<Map<string, string>> {
    const ids = [...new Set(userIds)];
    if (ids.length === 0) return new Map();
    const admins = await this.prisma.admin.findMany({
      where: { userId: { in: ids } },
      select: { userId: true, fullName: true },
    });
    return new Map(admins.map((admin) => [admin.userId, admin.fullName]));
  }

  async create(data: CreateReminderData) {
    return this.prisma.participantReminder.create({ data: toPrismaData(data) as Prisma.ParticipantReminderUncheckedCreateInput });
  }

  /**
   * Guarded update: only a draft or still-scheduled reminder is editable, so a
   * PUT that races the dispatcher cannot rewrite the subject of a message
   * already going out. Returns null when nothing matched, which the caller
   * turns into a 409 rather than a silent no-op. `expectedUpdatedAt` is the
   * row version the caller read: a concurrent edit bumps it, so the loser matches
   * nothing instead of overwriting a confirmation computed on other filters.
   */
  async updateIfEditable(id: string, data: UpdateReminderData, expectedUpdatedAt?: Date) {
    const result = await this.prisma.participantReminder.updateMany({
      where: {
        id,
        status: { in: [...REMINDER_EDITABLE_STATUSES] },
        ...(expectedUpdatedAt ? { updatedAt: expectedUpdatedAt } : {}),
      },
      data: toPrismaData(data),
    });
    if (result.count === 0) return null;
    return this.findById(id);
  }

  /**
   * Cancelling is the safety valve, so it is a single conditional UPDATE on the
   * statuses that can still be stopped: not yet claimed, or `sending` (a drip
   * in progress; the caller then cancels the remaining queued rows). `sent`,
   * `failed`-then-sent and already-cancelled emails match nothing and the
   * caller reports "too late".
   */
  async cancelIfNotSending(id: string) {
    const result = await this.prisma.participantReminder.updateMany({
      where: { id, status: { in: [...REMINDER_EDITABLE_STATUSES, REMINDER_STATUS.SENDING] } },
      data: { status: REMINDER_STATUS.CANCELLED, cancelledAt: new Date() },
    });
    if (result.count === 0) return null;
    return this.findById(id);
  }

  /** Ids of reminders whose send time has arrived. Ordered oldest-first. */
  async findDueIds(now: Date, limit: number): Promise<string[]> {
    const rows = await this.prisma.participantReminder.findMany({
      where: {
        status: REMINDER_STATUS.SCHEDULED,
        scheduledAt: { not: null, lte: now },
      },
      select: { id: true },
      orderBy: { scheduledAt: 'asc' },
      take: limit,
    });
    return rows.map((row) => row.id);
  }

  /**
   * THE idempotency primitive. A single `UPDATE ... WHERE id = $1 AND status =
   * 'scheduled'` is atomic in Postgres, so of any number of concurrent
   * dispatchers — a second scheduler tick, a second replica, a restart racing
   * itself — exactly one observes count === 1 and is allowed to queue the
   * recipients. Every other caller gets null and does nothing. Mirrors
   * LoaReleaseBatchRepository.release()'s `transitioned` flag.
   *
   * Only `scheduled` is ever claimed. A `sending` email is not re-claimed; it is
   * resumed by the drip, which works off its durable queued rows.
   */
  async claimForSending(id: string) {
    const result = await this.prisma.participantReminder.updateMany({
      where: { id, status: REMINDER_STATUS.SCHEDULED },
      // A re-claim after a failed attempt starts clean: audienceCount null means "queuing never completed".
      data: {
        status: REMINDER_STATUS.SENDING,
        dispatchedAt: new Date(),
        audienceCount: null,
        failureReason: null,
      },
    });
    if (result.count === 0) return null;
    return this.findById(id);
  }

  /** Ids of emails mid-drip (claimed, queued rows being released), oldest first. */
  async findSendingIds(limit: number): Promise<string[]> {
    const rows = await this.prisma.participantReminder.findMany({
      where: { status: REMINDER_STATUS.SENDING },
      select: { id: true },
      orderBy: { dispatchedAt: 'asc' },
      take: limit,
    });
    return rows.map((row) => row.id);
  }

  /**
   * A claim-time rule rejected the send (cap, growth hold, FF embargo). Guarded
   * on `sending` so it cannot overwrite a cancel. `updateMany` so updatedAt moves.
   */
  async markFailed(id: string, reason: string, db: Prisma.TransactionClient = this.prisma) {
    await db.participantReminder.updateMany({
      where: { id, status: REMINDER_STATUS.SENDING },
      data: { status: REMINDER_STATUS.FAILED, failureReason: reason },
    });
  }

  /**
   * Closes the send. Guarded on `sending` so a cancel or a manual edit that
   * somehow landed in between cannot be overwritten back to `sent`.
   * `audienceCount` is recorded even when it is 0 — an empty audience is a real
   * outcome and must not read as "never dispatched".
   */
  async markSent(id: string, audienceCount: number, db: Prisma.TransactionClient = this.prisma) {
    await db.participantReminder.updateMany({
      where: { id, status: REMINDER_STATUS.SENDING },
      data: { status: REMINDER_STATUS.SENT, sentAt: new Date(), audienceCount },
    });
  }
}

// ApplicationFilters is a plain JSON object; Prisma's Json input type just needs the cast.
function toPrismaData<T extends UpdateReminderData>(data: T) {
  const { filters, ...rest } = data;
  return filters ? { ...rest, filters: filters as Prisma.InputJsonObject } : rest;
}
