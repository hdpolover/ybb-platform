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

// count() and preview() only need the email to dedupe (id to load the listed few); skip personalData for what can be 20k rows.
const COUNT_ROW_SELECT = {
  id: true,
  participant: { select: { user: { select: { email: true } } } },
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

  /** People, not applications: equals findRecipients().length for the same filters. */
  async count(programId: string, filters: ApplicationFilters): Promise<number> {
    return (await this.loadPeopleHeads(programId, filters)).length;
  }

  async preview(
    programId: string,
    filters: ApplicationFilters,
    listLimit: number = REMINDER_AUDIENCE_PREVIEW_LIMIT,
  ): Promise<ReminderAudiencePreviewResult> {
    const heads = await this.loadPeopleHeads(programId, filters);
    // Full rows (personal_data) only for the listed few; same (createdAt, id) order as the dedupe.
    const listed = await this.readPrisma.participantApplication.findMany({
      where: { id: { in: heads.slice(0, listLimit).map((head) => head.id) } },
      select: AUDIENCE_ROW_SELECT,
      orderBy: AUDIENCE_ORDER,
    });
    return { count: heads.length, members: listed.map(toAudienceMember), listLimit };
  }

  /** Unbounded on purpose: a send must not silently skip anyone past a preview cap. */
  async findRecipients(programId: string, filters: ApplicationFilters): Promise<ParticipantReminderRecipient[]> {
    const people = await this.loadPeople(programId, filters);
    return people.map((row) => ({
      participantId: row.participant.id,
      userId: row.participant.user.id,
      email: row.participant.user.email,
      fullName: displayName(row) || 'Participant',
    }));
  }

  private async loadPeopleHeads(programId: string, filters: ApplicationFilters) {
    const rows = await this.readPrisma.participantApplication.findMany({
      where: this.buildWhere(programId, filters),
      select: COUNT_ROW_SELECT,
      orderBy: AUDIENCE_ORDER,
    });
    return uniqueByEmail(rows);
  }

  private async loadPeople(programId: string, filters: ApplicationFilters): Promise<AudienceRow[]> {
    const rows = await this.readPrisma.participantApplication.findMany({
      where: this.buildWhere(programId, filters),
      select: AUDIENCE_ROW_SELECT,
      orderBy: AUDIENCE_ORDER,
    });
    return uniqueByEmail(rows);
  }
}

// The one dedupe: two accounts can share an address; mail it once, to the earliest application.
// Rows arrive ordered (createdAt, id), so the first seen is the earliest.
function uniqueByEmail<T extends { participant: { user: { email: string } } }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = row.participant.user.email.trim().toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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
