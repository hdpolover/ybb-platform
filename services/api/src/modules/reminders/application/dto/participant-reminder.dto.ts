// src/modules/reminders/application/dto/participant-reminder.dto.ts
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { MAX_EMAIL_BODY_LENGTH } from '../../reminder.constants';
import { ParticipantEmailFiltersDto } from './participant-email-filters.dto';

/**
 * A scheduled send time must carry an EXPLICIT UTC offset (…+07:00 or …Z).
 *
 * The team is in Jakarta and thinks in WIB (Asia/Jakarta, UTC+7, no DST). A
 * bare "2026-09-09T08:00:00" would be parsed against whatever TZ the API
 * container happens to run in, which is exactly the class of mistake that put
 * a tier date on the wrong side of a day boundary. Requiring the offset means
 * the instant an admin picked is the instant that gets stored, with nothing
 * left to infer. The admin dashboard always appends +07:00.
 */
const ISO_DATETIME_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

const OFFSET_REQUIRED_MESSAGE =
  'scheduledAt must be an ISO-8601 datetime with an explicit UTC offset, e.g. 2026-09-09T08:00:00+07:00 (WIB)';

/** Body of POST :programId/reminders/audience. */
export class ReminderAudienceRequestDto {
  @IsObject() @ValidateNested() @Type(() => ParticipantEmailFiltersDto) filters: ParticipantEmailFiltersDto;
}

/** Body of POST :programId/reminders/preview: just what is needed to render it. */
export class PreviewParticipantEmailDto extends ReminderAudienceRequestDto {
  @IsString() @MinLength(1) @MaxLength(255) subject: string;

  /** Sanitised HTML. Tokens: {{participant_name}}, {{program_name}}, {{payments_url}}. */
  @IsString() @MinLength(1) @MaxLength(MAX_EMAIL_BODY_LENGTH) body: string;
}

export class CreateParticipantReminderDto extends PreviewParticipantEmailDto {
  /** Omit (and omit sendNow) to save as a draft. Needs expectedCount. */
  @IsOptional()
  @Matches(ISO_DATETIME_WITH_OFFSET, { message: OFFSET_REQUIRED_MESSAGE })
  scheduledAt?: string;

  /** Schedule for immediately. Mutually exclusive with scheduledAt. Needs expectedCount. */
  @IsOptional() @IsBoolean() sendNow?: boolean;

  /** The recipient count the admin reviewed; a mismatch is a 409 AUDIENCE_CHANGED. */
  @IsOptional() @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) expectedCount?: number;

  /** Required to schedule an audience over LARGE_AUDIENCE_THRESHOLD. */
  @IsOptional() @IsBoolean() acknowledgedLargeAudience?: boolean;

  /** Idempotency key, one per composer session: a retried create returns the saved email instead of a second one. */
  @IsOptional() @IsUUID() clientRequestId?: string;
}

export class UpdateParticipantReminderDto {
  @IsOptional() @IsObject() @ValidateNested() @Type(() => ParticipantEmailFiltersDto)
  filters?: ParticipantEmailFiltersDto;

  @IsOptional() @IsString() @MinLength(1) @MaxLength(255) subject?: string;

  @IsOptional() @IsString() @MinLength(1) @MaxLength(MAX_EMAIL_BODY_LENGTH) body?: string;

  /**
   * A datetime schedules (or reschedules) the email. `null` returns it to a
   * draft. Omitting the key leaves the current schedule untouched.
   */
  @IsOptional()
  @Matches(ISO_DATETIME_WITH_OFFSET, { message: OFFSET_REQUIRED_MESSAGE })
  scheduledAt?: string | null;

  @IsOptional() @IsBoolean() sendNow?: boolean;

  @IsOptional() @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) expectedCount?: number;

  @IsOptional() @IsBoolean() acknowledgedLargeAudience?: boolean;
}

// ─── Responses ────────────────────────────────────────────────────────────────

export class ParticipantReminderSendResponseDto {
  participantId: string;
  participantName: string;
  /** The address the email was actually addressed to, as of dispatch time. */
  email: string;
  status: 'queued' | 'pending' | 'sent' | 'failed' | 'cancelled';
  providerMessageId: string | null;
  errorMessage: string | null;
  attemptCount: number;
  sentAt: Date | null;
}

export class ParticipantReminderSendSummaryDto {
  total: number;
  queued: number;
  pending: number;
  sent: number;
  failed: number;
  cancelled: number;
}

export class ParticipantReminderResponseDto {
  id: string;
  programId: string;
  filters: ParticipantEmailFiltersDto;
  subject: string;
  body: string;
  scheduledAt: Date | null;
  status: 'draft' | 'scheduled' | 'sending' | 'sent' | 'cancelled' | 'failed';
  dispatchedAt: Date | null;
  sentAt: Date | null;
  cancelledAt: Date | null;
  /**
   * Audience size snapshotted at dispatch. Null until then; 0 is a real
   * outcome meaning nobody owed the fee when the send time arrived.
   */
  audienceCount: number | null;
  /** Recipient count the admin confirmed when scheduling. */
  confirmedCount: number | null;
  /** Why a `failed` email failed (e.g. held for audience growth). */
  failureReason: string | null;
  createdAt: Date;
  /** Null when the author's admin profile no longer exists. */
  createdBy: { id: string; name: string } | null;
  summary: ParticipantReminderSendSummaryDto;
}

export class ParticipantReminderDetailResponseDto extends ParticipantReminderResponseDto {
  /**
   * False before dispatch, and for any reminder that fanned out to nobody.
   * The UI must not render a bare "0 sent" for a reminder that never ran.
   */
  hasSendLog: boolean;
  /** @deprecated Kept empty for one release so the pre-paging dashboard degrades to an empty table. */
  recipients: ParticipantReminderSendResponseDto[];
}

/** One page of GET :programId/reminders/:id/recipients (the interceptor turns `items` into data + meta). */
export class ParticipantReminderRecipientsPageDto {
  items: ParticipantReminderSendResponseDto[];
  meta: ParticipantReminderListMetaDto;
}

export class ReminderAudienceMemberDto {
  applicationId: string;
  participantId: string;
  participantName: string;
  email: string;
  applicationStatus: string;
  registrationPaymentStatus: string;
  submittedAt: Date | null;
  registeredAt: Date;
}

export class ReminderAudiencePreviewDto {
  /** True total of people; `members` is capped at `listLimit`. */
  count: number;
  listLimit: number;
  members: ReminderAudienceMemberDto[];
  /** The subject/body rendered against the first member, when one was asked for. */
  preview: { subject: string; body: string } | null;
}

export class ParticipantReminderListMetaDto {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export class ParticipantReminderListResponseDto {
  data: ParticipantReminderResponseDto[];
  meta: ParticipantReminderListMetaDto;
}
