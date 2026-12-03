import { QueryHandler, IQueryHandler } from '@nestjs/cqrs';
import { Inject, NotFoundException } from '@nestjs/common';
import { GetAmbassadorDashboardQuery } from '../get-ambassador-dashboard.query';
import { IAmbassadorRepository } from '../../../../../core/interfaces/repositories/ambassador.repository.interface';
import { AmbassadorDashboardDto } from '../../../presentation/dto/ambassador.dto';
import { PrismaService } from '../../../../../shared/infrastructure/prisma/prisma.service';
import { buildAmbassadorShareLink, resolveBrandShareProgram } from '../../utils/ambassador-share-link.util';

@QueryHandler(GetAmbassadorDashboardQuery)
export class GetAmbassadorDashboardHandler implements IQueryHandler<GetAmbassadorDashboardQuery> {
    constructor(
        @Inject('IAmbassadorRepository')
        private readonly ambassadorRepository: IAmbassadorRepository,
        private readonly prisma: PrismaService,
    ) { }

    async execute(query: GetAmbassadorDashboardQuery): Promise<AmbassadorDashboardDto> {
        const { userId } = query;
        // Direct query to include relations for the dashboard read-model
            const ambassador = await this.prisma.ambassador.findUnique({
             where: { userId },
             include: {
                 referrals: {
                     where: { deletedAt: null },
                     orderBy: { referredAt: 'desc' },
                     include: {
                         participant: {
                             select: {
                                 id: true,
                                 fullName: true,
                             },
                         },
                         // The ambassador's single brand-wide code can now
                         // produce referrals across several programmes, so
                         // each row must say which one rather than leaving
                         // it implicit via ambassador.programId (which is
                         // only this ambassador's home programme, shown
                         // separately as programName below).
                         program: {
                             select: { id: true, name: true },
                         },
                     },
                 },
                 program: {
                     include: {
                         // Only websiteUrl is read below (share-link host).
                         brand: {
                             select: {
                                 websiteUrl: true
                             }
                         }
                     }
                 }
             }
        });

        if (!ambassador) {
            throw new NotFoundException('Ambassador profile not found');
        }

        // The link points at the brand's current registration edition, not the
        // ambassador's home programme (which may be an archived edition).
        const shareProgram = await resolveBrandShareProgram(this.prisma, ambassador.program.brandId);
        const shareLink = buildAmbassadorShareLink({
            ambassadorId: ambassador.id,
            websiteUrl: ambassador.program.brand.websiteUrl,
            programSlug: shareProgram?.slug ?? ambassador.program.slug,
        });

        // Map to DTO
        return {
            id: ambassador.id,
            fullName: ambassador.fullName,
            referralCode: ambassador.referralCode,
            totalReferrals: ambassador.totalReferrals,
            successfulReferrals: ambassador.successfulReferrals,
            isActive: ambassador.isActive,
            programName: ambassador.program.name,
            shareProgramName: shareProgram?.name ?? ambassador.program.name,
            shareLink,
            referrals: ambassador.referrals.map((referral) => ({
                id: referral.id,
                participantId: referral.participant.id,
                participantName: referral.participant.fullName || 'Participant',
                programId: referral.programId,
                programName: referral.program.name,
                status: referral.status,
                referredAt: referral.referredAt,
                registeredAt: referral.registeredAt,
                appliedAt: referral.appliedAt,
                acceptedAt: referral.acceptedAt,
                completedAt: referral.completedAt,
                daysToRegister: referral.daysToRegister,
                daysToApply: referral.daysToApply,
                daysToAccept: referral.daysToAccept,
                totalConversionDays: referral.totalConversionDays,
            })),
        };
    }
}
