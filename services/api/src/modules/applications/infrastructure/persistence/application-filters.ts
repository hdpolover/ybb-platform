// src/modules/applications/infrastructure/persistence/application-filters.ts
import { ApplicationCategory as PrismaApplicationCategory, PaymentStatus, Prisma } from '@prisma/client';
import { ApplicationStatus, ScoreStatusFilter, toScoreStatusWhere } from '@core/entities/participant-application.entity';
import { buildWibDateRangeFilter } from '@shared/utils/wib-time';
import { buildApplicationSearchFilter } from './application-search.filter';

/** The participant-list filters, shared by the list, the export and the email audience. */
export interface ApplicationFilters {
  status?: ApplicationStatus;
  category?: string;
  search?: string;
  country?: string;
  registrationPaymentStatus?: PaymentStatus;
  programPaymentStatus?: PaymentStatus;
  scoreStatus?: ScoreStatusFilter;
  startDate?: string;
  endDate?: string;
  /** 'none' = no funding decision recorded yet. */
  fundingDecision?: 'awarded' | 'not_awarded' | 'none';
  participationCategoryId?: string;
}

/**
 * Filter clauses only. Callers AND in their own scope (programId, brand,
 * programIds) and the deletedAt / ACTIVE_PARTICIPANT_WHERE seeds.
 */
export function buildApplicationWhere(filters: ApplicationFilters): Prisma.ParticipantApplicationWhereInput {
  const where: Prisma.ParticipantApplicationWhereInput = {};

  if (filters.status) where.status = filters.status;
  if (filters.category) where.applicationCategory = filters.category as PrismaApplicationCategory;
  if (filters.search) where.OR = buildApplicationSearchFilter(filters.search);
  if (filters.country) {
    where.AND = [
      {
        OR: [
          { participant: { originCountry: { contains: filters.country, mode: 'insensitive' } } },
          { participant: { nationality: { contains: filters.country, mode: 'insensitive' } } },
        ],
      },
    ];
  }
  if (filters.registrationPaymentStatus) where.registrationPaymentStatus = filters.registrationPaymentStatus;
  if (filters.programPaymentStatus) where.programPaymentStatus = filters.programPaymentStatus;
  if (filters.scoreStatus) where.scoreStatus = toScoreStatusWhere(filters.scoreStatus);
  if (filters.fundingDecision) {
    where.fundingDecision = filters.fundingDecision === 'none' ? null : filters.fundingDecision;
  }
  if (filters.participationCategoryId) where.participationCategoryId = filters.participationCategoryId;

  const createdAt = buildWibDateRangeFilter(filters.startDate, filters.endDate);
  if (createdAt) where.createdAt = createdAt;

  return where;
}
