// src/modules/reminders/application/services/reminder-response.mapper.ts
import {
  ParticipantReminderResponseDto,
  ParticipantReminderSendSummaryDto,
} from '../dto/participant-reminder.dto';

export type ReminderRow = Omit<ParticipantReminderResponseDto, 'summary' | 'status' | 'filters' | 'createdBy'> & {
  createdBy: string;
  status: string;
  filters: unknown;
  updatedAt: Date;
};

export const EMPTY_SUMMARY: ParticipantReminderSendSummaryDto = {
  total: 0,
  queued: 0,
  pending: 0,
  sent: 0,
  failed: 0,
  cancelled: 0,
};

export function toResponse(
  reminder: ReminderRow,
  summary: ParticipantReminderSendSummaryDto,
  authorNames: ReadonlyMap<string, string> = new Map(),
): ParticipantReminderResponseDto {
  return {
    id: reminder.id,
    programId: reminder.programId,
    filters: (reminder.filters ?? {}) as ParticipantReminderResponseDto['filters'],
    subject: reminder.subject,
    body: reminder.body,
    scheduledAt: reminder.scheduledAt,
    status: reminder.status as ParticipantReminderResponseDto['status'],
    dispatchedAt: reminder.dispatchedAt,
    sentAt: reminder.sentAt,
    cancelledAt: reminder.cancelledAt,
    audienceCount: reminder.audienceCount,
    confirmedCount: reminder.confirmedCount,
    failureReason: reminder.failureReason,
    createdAt: reminder.createdAt,
    createdBy: authorNames.has(reminder.createdBy)
      ? { id: reminder.createdBy, name: authorNames.get(reminder.createdBy) as string }
      : null,
    summary,
  };
}
