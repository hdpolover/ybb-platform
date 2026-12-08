// src/modules/reminders/application/services/reminder-schedule.ts
import { BadRequestException, ConflictException } from '@nestjs/common';
import { ApplicationFilters } from '@modules/applications/infrastructure/persistence/application-filters';
import {
  LARGE_AUDIENCE_THRESHOLD,
  MAX_EMAIL_RECIPIENTS,
  REMINDER_STATUS,
  ReminderStatus,
} from '../../reminder.constants';
import { assertFundingFilterAllowed } from './funding-embargo';
import { ParticipantEmailAudienceService } from './participant-email-audience.service';

export interface ScheduleRequest {
  sendNow?: boolean;
  /** A datetime schedules; null returns to draft; undefined leaves it alone. */
  scheduledAt?: string | null;
  expectedCount?: number;
  acknowledgedLargeAudience?: boolean;
}

/** The fields a (re)schedule or a return-to-draft writes together. */
export interface ScheduleFields {
  status: ReminderStatus;
  scheduledAt: Date | null;
  confirmedCount: number | null;
  failureReason: null;
}

const DRAFT_FIELDS: ScheduleFields = {
  status: REMINDER_STATUS.DRAFT,
  scheduledAt: null,
  confirmedCount: null,
  failureReason: null,
};

/**
 * The DTO already guarantees an explicit UTC offset, so this is a real
 * instant. A past time would be picked up by the very next dispatcher tick and
 * mail everyone immediately, the one input mistake with no undo, so it is
 * rejected. `sendNow` is the deliberate way to send immediately.
 */
function resolveScheduleTime(request: ScheduleRequest, now: Date): Date | 'draft' | 'unchanged' {
  if (request.sendNow && request.scheduledAt) {
    throw new BadRequestException('Use either sendNow or scheduledAt, not both.');
  }
  if (request.sendNow) return now;
  if (request.scheduledAt === undefined) return 'unchanged';
  if (request.scheduledAt === null || request.scheduledAt === '') return 'draft';

  const scheduledAt = new Date(request.scheduledAt);
  if (Number.isNaN(scheduledAt.getTime())) {
    throw new BadRequestException('scheduledAt is not a valid datetime');
  }
  if (scheduledAt.getTime() <= now.getTime()) {
    throw new BadRequestException(
      'scheduledAt must be in the future — a past send time would dispatch on the next tick.',
    );
  }
  return scheduledAt;
}

/**
 * Re-counts the audience and refuses to schedule unless the admin saw this
 * exact number. Returns the count to store as confirmedCount. Every check
 * counts PEOPLE (the same unit dispatch sends to).
 */
async function confirmAudience(
  audience: ParticipantEmailAudienceService,
  program: { id: string; fundingResultsAnnouncedAt: Date | null },
  filters: ApplicationFilters,
  request: ScheduleRequest,
  now: Date,
): Promise<number> {
  assertFundingFilterAllowed(filters, program.fundingResultsAnnouncedAt, now);
  if (request.expectedCount === undefined) {
    throw new BadRequestException('expectedCount is required to schedule an email.');
  }

  const count = await audience.count(program.id, filters);
  if (count > MAX_EMAIL_RECIPIENTS) {
    throw new BadRequestException(
      `This email would reach ${count} people; the limit is ${MAX_EMAIL_RECIPIENTS}. Narrow the filters.`,
    );
  }
  if (count !== request.expectedCount) {
    throw new ConflictException({
      code: 'AUDIENCE_CHANGED',
      count,
      message: 'The recipient list changed. Review it and confirm again.',
    });
  }
  if (count > LARGE_AUDIENCE_THRESHOLD && !request.acknowledgedLargeAudience) {
    throw new BadRequestException(
      `This email would reach ${count} people. Acknowledge the large audience to schedule it.`,
    );
  }
  return count;
}

/**
 * What a create/update writes for status, send time and confirmed count.
 * - Scheduling (sendNow or a datetime) runs every check against `filters`.
 * - Draft saves skip count/cap/embargo; editing filters on a scheduled or
 *   failed email returns it to draft because the confirmation no longer holds.
 * - `existing` is null on create, where "no schedule asked" means draft.
 * Returns {} when the schedule must stay as it is.
 */
export async function planScheduleChange(
  audience: ParticipantEmailAudienceService,
  program: { id: string; fundingResultsAnnouncedAt: Date | null },
  existing: { status: string } | null,
  filters: ApplicationFilters,
  filtersEdited: boolean,
  request: ScheduleRequest,
  now: Date = new Date(),
): Promise<Partial<ScheduleFields>> {
  const time = resolveScheduleTime(request, now);
  if (time instanceof Date) {
    const confirmedCount = await confirmAudience(audience, program, filters, request, now);
    return { status: REMINDER_STATUS.SCHEDULED, scheduledAt: time, confirmedCount, failureReason: null };
  }

  const toDraft =
    time === 'draft' || !existing || (filtersEdited && existing.status !== REMINDER_STATUS.DRAFT);
  return toDraft ? DRAFT_FIELDS : {};
}
