import { ApplicationStatus, ApplicationCategory, ScoreStatusFilter } from '@core/entities/participant-application.entity';
import { PaymentStatus } from '@prisma/client';

export class ExportApplicationsQuery {
    constructor(
        /** Scope-checked by the controller; undefined means "not filtered by brand". */
        public readonly brandId?: string,
        public readonly programId?: string,
        public readonly status?: ApplicationStatus,
        public readonly category?: ApplicationCategory,
        public readonly search?: string,
        public readonly startDate?: string,
        public readonly endDate?: string,
        public readonly scoreStatus?: ScoreStatusFilter,
        /** Set for callers scoped to specific programs instead of a whole brand. */
        public readonly programIds?: string[],
        public readonly country?: string,
        public readonly registrationPaymentStatus?: PaymentStatus,
        public readonly programPaymentStatus?: PaymentStatus,
        public readonly fundingDecision?: 'awarded' | 'not_awarded' | 'none',
        public readonly participationCategoryId?: string,
    ) { }
}
