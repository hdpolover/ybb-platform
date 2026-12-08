// src/modules/reminders/application/services/participant-email-audience.service.ts
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ApplicationFilters,
  buildApplicationWhere,
} from '@modules/applications/infrastructure/persistence/application-filters';
import { readPersonalDataField } from '@modules/portal/application/services/loa-render-data.service';
import { PrismaReadService } from '@shared/infrastructure/prisma/prisma-read.service';
import { ACTIVE_PARTICIPANT_WHERE } from '@shared/utils/active-participant.filter';
import { ParticipantReminderRecipient } from '../../../../common/types/events';
import { REMINDER_AUDIENCE_PREVIEW_LIMIT } from '../../reminder.constants';
import { ReminderAudienceMemberBase, ReminderAudiencePreviewResult } from './reminder-audience.types';

const AUDIENCE_ROW_SELECT = {
  id: true,
  status: true,
  registrationPaymentStatus: true,
  submittedAt: true,
  createdAt: true,
  personalData: true,
  participant: {
    select: {
      id: true,
      fullName: true,
      user: { select: { id: true, email: true } },
    },
  },
} satisfies Prisma.ParticipantApplicationSelect;

type AudienceRow = Prisma.ParticipantApplicationGetPayload<{ select: typeof AUDIENCE_ROW_SELECT }>;

// Stable order so previews, sends and the dedupe's "earliest application" agree.
const AUDIENCE_ORDER = [
  { createdAt: 'asc' },
  { id: 'asc' },
] satisfies Prisma.ParticipantApplicationOrderByWithRelationInput[];

/**
 * The email audience is "the participant-list filters" for one program,
 * resolved at call time. The scope keys come after the filter spread so a
 * filter clause can never widen the audience beyond the program.
 */
@Injectable()
export class ParticipantEmailAudienceService {
  constructor(private readonly readPrisma: PrismaReadService) {}

  private buildWhere(programId: string, filters: ApplicationFilters): Prisma.ParticipantApplicationWhereInput {
    return {
      ...buildApplicationWhere(filters),
      programId,
      deletedAt: null,
      participant: ACTIVE_PARTICIPANT_WHERE,
    };
  }

  count(programId: string, filters: ApplicationFilters): Promise<number> {
    return this.readPrisma.participantApplication.count({ where: this.buildWhere(programId, filters) });
  }

  async preview(
    programId: string,
    filters: ApplicationFilters,
    listLimit: number = REMINDER_AUDIENCE_PREVIEW_LIMIT,
  ): Promise<ReminderAudiencePreviewResult> {
    const where = this.buildWhere(programId, filters);
    const [count, rows] = await Promise.all([
      this.readPrisma.participantApplication.count({ where }),
      this.readPrisma.participantApplication.findMany({
        where,
        select: AUDIENCE_ROW_SELECT,
        orderBy: AUDIENCE_ORDER,
        take: listLimit,
      }),
    ]);
    return { count, members: rows.map(toAudienceMember), listLimit };
  }

  /** Unbounded on purpose: a send must not silently skip anyone past a preview cap. */
  async findRecipients(programId: string, filters: ApplicationFilters): Promise<ParticipantReminderRecipient[]> {
    const rows = await this.readPrisma.participantApplication.findMany({
      where: this.buildWhere(programId, filters),
      select: AUDIENCE_ROW_SELECT,
      orderBy: AUDIENCE_ORDER,
    });

    // Two accounts can share an address; mail it once, to the earliest application.
    const byEmail = new Map<string, ParticipantReminderRecipient>();
    for (const row of rows) {
      const key = row.participant.user.email.trim().toLowerCase();
      if (byEmail.has(key)) continue;
      byEmail.set(key, {
        participantId: row.participant.id,
        userId: row.participant.user.id,
        email: row.participant.user.email,
        fullName: displayName(row) || 'Participant',
      });
    }
    return [...byEmail.values()];
  }
}

// participants.full_name is '' until onboarding; the real name may only be in personal_data.
function displayName(row: AudienceRow): string {
  return readPersonalDataField(row.personalData, 'full_name', row.participant.fullName);
}

function toAudienceMember(row: AudienceRow): ReminderAudienceMemberBase {
  return {
    applicationId: row.id,
    participantId: row.participant.id,
    participantName: displayName(row) || row.participant.user.email,
    email: row.participant.user.email,
    applicationStatus: row.status,
    registrationPaymentStatus: row.registrationPaymentStatus,
    submittedAt: row.submittedAt,
    registeredAt: row.createdAt,
  };
}
