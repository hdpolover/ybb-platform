// src/modules/reminders/application/dto/participant-email-filters.dto.ts
import { PaymentStatus } from '@prisma/client';
import { IsIn, IsISO8601, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { ApplicationCategory, ApplicationStatus } from '@core/entities/participant-application.entity';
import { ApplicationFilters } from '@modules/applications/infrastructure/persistence/application-filters';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The participant-list filters an admin can aim an email at. `scoreStatus` is
 * deliberately absent: scores are not visible to participants-only admins.
 * Global ValidationPipe forbids unknown keys, so every field needs a decorator.
 */
export class ParticipantEmailFiltersDto implements ApplicationFilters {
  @IsOptional() @IsIn(Object.values(ApplicationStatus)) status?: ApplicationStatus;

  @IsOptional() @IsIn(Object.values(ApplicationCategory)) category?: string;

  @IsOptional() @IsString() @MaxLength(200) search?: string;

  @IsOptional() @IsString() @MaxLength(200) country?: string;

  @IsOptional() @IsIn(Object.values(PaymentStatus)) registrationPaymentStatus?: PaymentStatus;

  @IsOptional() @IsIn(Object.values(PaymentStatus)) programPaymentStatus?: PaymentStatus;

  @IsOptional() @IsISO8601({ strict: true }) @Matches(DATE_ONLY, { message: 'startDate must be YYYY-MM-DD' }) startDate?: string;

  @IsOptional() @IsISO8601({ strict: true }) @Matches(DATE_ONLY, { message: 'endDate must be YYYY-MM-DD' }) endDate?: string;

  @IsOptional() @IsIn(['awarded', 'not_awarded', 'none']) fundingDecision?: 'awarded' | 'not_awarded' | 'none';

  @IsOptional() @IsUUID() participationCategoryId?: string;
}
