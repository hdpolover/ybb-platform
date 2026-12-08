// src/modules/reminders/application/services/funding-embargo.ts
import { BadRequestException } from '@nestjs/common';
import { ApplicationFilters } from '@modules/applications/infrastructure/persistence/application-filters';

/** Filtering by FF result before it is announced would leak it through who gets mailed. */
export function assertFundingFilterAllowed(filters: ApplicationFilters, announcedAt: Date | null, now: Date): void {
  if (filters.fundingDecision && (!announcedAt || announcedAt > now)) {
    throw new BadRequestException('FF results are not announced yet');
  }
}
