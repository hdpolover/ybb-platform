// src/modules/applications/infrastructure/persistence/application-filters.spec.ts
import { Prisma } from '@prisma/client';
import { ScoreStatus, toScoreStatusWhere } from '@core/entities/participant-application.entity';
import { buildWibDateRangeFilter } from '@shared/utils/wib-time';
import { buildApplicationSearchFilter } from './application-search.filter';
import { ApplicationFilters, buildApplicationWhere } from './application-filters';

// Verbatim copy of the inline clauses ApplicationRepository.findByProgram used before the extraction.
function legacyWhere(filters: ApplicationFilters): Prisma.ParticipantApplicationWhereInput {
  const where: Prisma.ParticipantApplicationWhereInput = {};
  if (filters.status) where.status = filters.status;
  if (filters.category) where.applicationCategory = filters.category as never;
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
  const createdAt = buildWibDateRangeFilter(filters.startDate, filters.endDate);
  if (createdAt) where.createdAt = createdAt;
  return where;
}

describe('buildApplicationWhere', () => {
  it('returns an empty where for no filters', () => {
    expect(buildApplicationWhere({})).toEqual({});
  });

  it('maps fundingDecision none to null and passes awarded through', () => {
    expect(buildApplicationWhere({ fundingDecision: 'none' })).toEqual({ fundingDecision: null });
    expect(buildApplicationWhere({ fundingDecision: 'awarded' })).toEqual({ fundingDecision: 'awarded' });
    expect(buildApplicationWhere({ fundingDecision: 'not_awarded' })).toEqual({ fundingDecision: 'not_awarded' });
  });

  it('filters by participation category id', () => {
    expect(buildApplicationWhere({ participationCategoryId: 'c1' })).toEqual({ participationCategoryId: 'c1' });
  });

  it('matches the pre-extraction repository where for all 9 legacy filter fields', () => {
    const filters: ApplicationFilters = {
      status: 'submitted' as ApplicationFilters['status'],
      category: 'fully_funded',
      search: 'jane',
      country: 'indo',
      registrationPaymentStatus: 'paid',
      programPaymentStatus: 'unpaid',
      scoreStatus: [ScoreStatus.SCORED, ScoreStatus.PENDING],
      startDate: '2026-01-01',
      endDate: '2026-02-01',
    };
    expect(buildApplicationWhere(filters)).toEqual(legacyWhere(filters));
  });
});
