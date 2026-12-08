// src/modules/reminders/application/services/participant-reminder.service.ts
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@prisma/client';
import { ApplicationFilters } from '@modules/applications/infrastructure/persistence/application-filters';
import { readPersonalDataField } from '@modules/portal/application/services/loa-render-data.service';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { ParticipantReminderRepository } from '../../infrastructure/persistence/participant-reminder.repository';
import { ParticipantReminderSendRepository } from '../../infrastructure/persistence/participant-reminder-send.repository';
import { ParticipantEmailAudienceService } from './participant-email-audience.service';
import { planScheduleChange } from './reminder-schedule';
import { renderReminderPreview, sanitizeReminderBody } from './reminder-preview';
import { EMPTY_SUMMARY, ReminderRow, toResponse } from './reminder-response.mapper';
import {
  REMINDER_EDITABLE_STATUSES,
  REMINDER_LIST_DEFAULT_LIMIT,
  REMINDER_LIST_MAX_LIMIT,
  REMINDER_RECIPIENTS_DEFAULT_LIMIT,
  REMINDER_SEND_STATUS_VALUES,
  REMINDER_STATUS_VALUES,
  ReminderStatus,
} from '../../reminder.constants';
import {
  CreateParticipantReminderDto,
  ParticipantReminderDetailResponseDto,
  ParticipantReminderListResponseDto,
  ParticipantReminderRecipientsPageDto,
  ParticipantReminderResponseDto,
  ParticipantReminderSendResponseDto,
  ParticipantReminderSendSummaryDto,
  ReminderAudiencePreviewDto,
  UpdateParticipantReminderDto,
} from '../dto/participant-reminder.dto';

export interface ListRemindersQuery {
  page?: number;
  limit?: number;
  status?: string;
  search?: string;
}

/**
 * Admin-facing CRUD for participant emails. Nothing here sends anything: the
 * only send path is ParticipantReminderDispatchService's cron, reached
 * exclusively by an email an admin explicitly moved to `scheduled` after
 * confirming the recipient count.
 */
@Injectable()
export class ParticipantReminderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reminderRepo: ParticipantReminderRepository,
    private readonly sendRepo: ParticipantReminderSendRepository,
    private readonly audience: ParticipantEmailAudienceService,
  ) {}

  async previewAudience(programId: string, filters: ApplicationFilters): Promise<ReminderAudiencePreviewDto> {
    await this.loadProgram(programId);
    const result = await this.audience.preview(programId, filters);
    return { count: result.count, listLimit: result.listLimit, members: result.members, preview: null };
  }

  /**
   * Same audience, plus the draft rendered against the first real member, so an
   * admin sees the exact text a participant will read before committing to a
   * send time. Falls back to a sample name when the audience is empty.
   */
  async previewMessage(
    programId: string,
    subject: string,
    body: string,
    filters: ApplicationFilters,
  ): Promise<ReminderAudiencePreviewDto> {
    const program = await this.loadProgram(programId);
    const result = await this.audience.preview(programId, filters, 1);
    const participantName = result.members[0]?.participantName ?? 'Participant';

    return {
      count: result.count,
      listLimit: result.listLimit,
      members: result.members,
      preview: renderReminderPreview(subject, body, participantName, program),
    };
  }

  /**
   * Paginated, filterable list — no endpoint here may return an unbounded
   * result set. `status` and `search` are both optional; an invalid status
   * value is silently ignored rather than erroring, since it can only arrive
   * from a stale/hand-edited URL, not from the filter UI itself.
   */
  async list(
    programId: string,
    query: ListRemindersQuery = {},
  ): Promise<ParticipantReminderListResponseDto> {
    await this.loadProgram(programId);

    const { page, limit } = clampPaging(query, REMINDER_LIST_DEFAULT_LIMIT);
    const status =
      query.status && REMINDER_STATUS_VALUES.includes(query.status) ? query.status : undefined;
    const search = query.search?.trim() || undefined;

    const { rows, total } = await this.reminderRepo.findByProgram(programId, {
      page,
      limit,
      status,
      search,
    });
    const summaries = await this.summariesFor(rows.map((reminder) => reminder.id));
    const authors = await this.reminderRepo.findAuthorNames(rows.map((reminder) => reminder.createdBy));

    return {
      data: rows.map((reminder) => toResponse(reminder, summaries.get(reminder.id) ?? EMPTY_SUMMARY, authors)),
      meta: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async get(
    programId: string,
    reminderId: string,
  ): Promise<ParticipantReminderDetailResponseDto> {
    const reminder = await this.assertReminderInProgram(programId, reminderId);
    const summary = (await this.summariesFor([reminderId])).get(reminderId) ?? EMPTY_SUMMARY;

    return {
      ...(await this.respond(reminder, summary)),
      // A reminder that has not dispatched has no log yet; one that dispatched
      // to an empty audience has none either, and audienceCount === 0 is what
      // distinguishes those two in the UI.
      hasSendLog: summary.total > 0,
      recipients: [],
    };
  }

  /** One page of the delivery log, optionally narrowed to one send status. */
  async getRecipients(
    programId: string,
    reminderId: string,
    query: { page?: number; limit?: number; status?: string } = {},
  ): Promise<ParticipantReminderRecipientsPageDto> {
    await this.assertReminderInProgram(programId, reminderId);
    const { page, limit } = clampPaging(query, REMINDER_RECIPIENTS_DEFAULT_LIMIT);
    const status = query.status || undefined;
    if (status && !REMINDER_SEND_STATUS_VALUES.includes(status)) {
      throw new BadRequestException(`status must be one of: ${REMINDER_SEND_STATUS_VALUES.join(', ')}`);
    }

    const { rows, total } = await this.sendRepo.findPageByReminder(reminderId, { page, limit, status });
    return {
      items: await this.attachParticipantNames(programId, rows),
      meta: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async create(
    programId: string,
    dto: CreateParticipantReminderDto,
    adminUserId: string,
  ): Promise<ParticipantReminderResponseDto> {
    const program = await this.loadProgram(programId);
    const key = dto.clientRequestId;
    if (key) {
      const prior = await this.reminderRepo.findByClientRequestId(key);
      if (prior) return this.replayCreate(programId, prior, dto);
    }
    const schedule = await planScheduleChange(this.audience, program, null, dto.filters, true, dto);

    let reminder;
    try {
      reminder = await this.reminderRepo.create({
        programId,
        filters: dto.filters,
        subject: dto.subject,
        body: sanitizeReminderBody(dto.body),
        createdBy: adminUserId,
        clientRequestId: key,
        ...(schedule as Required<typeof schedule>),
      });
    } catch (error) {
      // Lost the race to an identical retry: the key's unique index fired, so return the winner's row.
      if (!key || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      const winner = await this.reminderRepo.findByClientRequestId(key);
      if (!winner) throw error;
      return this.replayCreate(programId, winner, dto);
    }

    return this.respond(reminder, EMPTY_SUMMARY);
  }

  async update(
    programId: string,
    reminderId: string,
    dto: UpdateParticipantReminderDto,
  ): Promise<ParticipantReminderResponseDto> {
    const existing = await this.assertReminderInProgram(programId, reminderId);
    this.assertEditable(existing);
    const program = await this.loadProgram(programId);

    const filters = dto.filters ?? (existing.filters as ApplicationFilters);
    const schedule = await planScheduleChange(
      this.audience,
      program,
      existing,
      filters,
      dto.filters !== undefined,
      dto,
    );

    const updated = await this.reminderRepo.updateIfEditable(
      reminderId,
      {
        ...(dto.filters !== undefined ? { filters: dto.filters } : {}),
        ...(dto.subject !== undefined ? { subject: dto.subject } : {}),
        ...(dto.body !== undefined ? { body: sanitizeReminderBody(dto.body) } : {}),
        ...schedule,
      },
      existing.updatedAt,
    );

    if (!updated) {
      // The dispatcher claimed it, or another admin saved, between the read above and this write.
      throw new ConflictException('This email changed while you were editing it. Reload it and try again.');
    }

    const summaries = await this.summariesFor([reminderId]);
    return this.respond(updated, summaries.get(reminderId) ?? EMPTY_SUMMARY);
  }

  async cancel(
    programId: string,
    reminderId: string,
  ): Promise<ParticipantReminderResponseDto> {
    await this.assertReminderInProgram(programId, reminderId);
    const cancelled = await this.reminderRepo.cancelIfNotSending(reminderId);

    if (!cancelled) {
      throw new ConflictException('This email has already been sent or cancelled.');
    }
    // A mid-drip cancel: rows not yet released must never go out.
    await this.sendRepo.cancelQueued(reminderId);

    const summaries = await this.summariesFor([reminderId]);
    return this.respond(cancelled, summaries.get(reminderId) ?? EMPTY_SUMMARY);
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private async respond(reminder: ReminderRow, summary: ParticipantReminderSendSummaryDto) {
    return toResponse(reminder, summary, await this.reminderRepo.findAuthorNames([reminder.createdBy]));
  }

  /**
   * The key already saved an email: same program and same content returns it as-is. Another
   * program's key is a client bug; changed content must not be silently swallowed by the old row.
   */
  private async replayCreate(programId: string, existing: ReminderRow, dto: CreateParticipantReminderDto) {
    if (existing.programId !== programId) {
      throw new ConflictException('This request id was already used for another program.');
    }
    const sameContent =
      existing.subject === dto.subject &&
      existing.body === sanitizeReminderBody(dto.body) &&
      // JSON round trip normalises the DTO instance (drops undefined keys) to what was stored.
      isDeepStrictEqual(existing.filters ?? {}, JSON.parse(JSON.stringify(dto.filters)));
    if (!sameContent) {
      throw new ConflictException('This email was already saved from this window. Close it and check the Emails list.');
    }
    const summaries = await this.summariesFor([existing.id]);
    return this.respond(existing, summaries.get(existing.id) ?? EMPTY_SUMMARY);
  }

  private assertEditable(reminder: ReminderRow): void {
    if (!REMINDER_EDITABLE_STATUSES.includes(reminder.status as ReminderStatus)) {
      throw new ConflictException(`An email with status "${reminder.status}" can no longer be edited.`);
    }
  }

  private async loadProgram(programId: string) {
    const program = await this.prisma.program.findFirst({
      where: { id: programId, deletedAt: null },
      select: {
        id: true,
        name: true,
        fundingResultsAnnouncedAt: true,
        brand: { select: { websiteUrl: true, landingUrl: true } },
      },
    });
    if (!program) {
      throw new NotFoundException('Program not found');
    }
    return program;
  }

  private async assertReminderInProgram(
    programId: string,
    reminderId: string,
  ): Promise<ReminderRow> {
    const reminder = await this.reminderRepo.findById(reminderId);
    if (!reminder || reminder.programId !== programId) {
      throw new NotFoundException('Reminder not found');
    }
    return reminder;
  }

  private async summariesFor(
    reminderIds: string[],
  ): Promise<Map<string, ParticipantReminderSendSummaryDto>> {
    const grouped = await this.sendRepo.summariseByReminderIds(reminderIds);

    return grouped.reduce((byReminderId, row) => {
      const current = byReminderId.get(row.reminderId) ?? { ...EMPTY_SUMMARY };
      const count = row._count._all;
      byReminderId.set(row.reminderId, {
        ...current,
        total: current.total + count,
        [row.status]:
          (current[row.status as keyof ParticipantReminderSendSummaryDto] ?? 0) + count,
      });
      return byReminderId;
    }, new Map<string, ParticipantReminderSendSummaryDto>());
  }

  /**
   * The send log deliberately stores no name (it snapshots the email address
   * because that is what delivery used). Resolved here in one extra query
   * rather than via a Prisma relation, so the new table needs no foreign key to
   * participants. Same treatment as the LOA recipient-send read path.
   */
  private async attachParticipantNames(
    programId: string,
    sends: Array<{
      participantId: string;
      email: string;
      status: string;
      providerMessageId: string | null;
      errorMessage: string | null;
      attemptCount: number;
      sentAt: Date | null;
    }>,
  ): Promise<ParticipantReminderSendResponseDto[]> {
    if (sends.length === 0) {
      return [];
    }

    // The real name often lives only in personal_data; participants.full_name is '' until onboarding.
    const applications = await this.prisma.participantApplication.findMany({
      where: { programId, participantId: { in: sends.map((send) => send.participantId) }, deletedAt: null },
      select: { participantId: true, personalData: true, participant: { select: { fullName: true } } },
    });
    const nameById = new Map<string, string>();
    for (const app of applications) {
      const name = readPersonalDataField(app.personalData, 'full_name', app.participant.fullName);
      if (name && !nameById.has(app.participantId)) nameById.set(app.participantId, name);
    }

    return sends.map((send) => ({
      participantId: send.participantId,
      // An empty cell reads as a bug, so fall back to the address we actually mailed.
      participantName: nameById.get(send.participantId) || send.email,
      email: send.email,
      status: send.status as ParticipantReminderSendResponseDto['status'],
      providerMessageId: send.providerMessageId,
      errorMessage: send.errorMessage,
      attemptCount: send.attemptCount,
      sentAt: send.sentAt,
    }));
  }
}

// Number(garbageString) is NaN, and a malformed page/limit query param must
// fall back to the default rather than propagate NaN into Prisma's skip/take.
function clampPaging(query: { page?: number; limit?: number }, defaultLimit: number) {
  const page = Math.max(1, Number.isFinite(query.page) ? (query.page as number) : 1);
  const limit = Math.min(
    REMINDER_LIST_MAX_LIMIT,
    Math.max(1, Number.isFinite(query.limit) ? (query.limit as number) : defaultLimit),
  );
  return { page, limit };
}
