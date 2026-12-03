import { QueryHandler, IQueryHandler } from '@nestjs/cqrs';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GetAmbassadorReferralsQuery } from '../../commands/ambassador-admin.commands';

@QueryHandler(GetAmbassadorReferralsQuery)
export class GetAmbassadorReferralsHandler implements IQueryHandler<GetAmbassadorReferralsQuery> {
    constructor(private readonly prisma: PrismaService) {}

    async execute(query: GetAmbassadorReferralsQuery) {
        const { ambassadorId, allowedProgramIds, page, limit } = query;

        const ambassador = await this.prisma.ambassador.findUnique({
            where: { id: ambassadorId },
            select: { id: true },
        });

        if (!ambassador) {
            throw new NotFoundException(`Ambassador ${ambassadorId} not found`);
        }

        const skip = (page - 1) * limit;

        // Referral rows carry participant names and emails and stay per programme:
        // a scoped caller sees only referrals attributed to programmes they hold,
        // even though the ambassador is visible brand-wide. null (platform) is the
        // only unrestricted value; [] yields `in: []`, which matches nothing.
        const where: Prisma.AmbassadorReferralWhereInput =
            allowedProgramIds === null ? { ambassadorId } : { ambassadorId, programId: { in: allowedProgramIds } };

        const [referrals, total] = await Promise.all([
            this.prisma.ambassadorReferral.findMany({
                where,
                skip,
                take: limit,
                orderBy: { referredAt: 'desc' },
                include: {
                    participant: {
                        include: {
                            user: {
                                select: { email: true },
                            },
                        },
                    },
                    // An ambassador's single brand-wide code can now produce
                    // referrals across several programmes, so each row must
                    // say which one it belongs to rather than leaving it
                    // implicit via ambassador.programId.
                    program: {
                        select: { id: true, name: true },
                    },
                },
            }),
            this.prisma.ambassadorReferral.count({ where }),
        ]);

        return {
            data: referrals.map((r) => ({
                id: r.id,
                status: r.status,
                participantId: r.participantId,
                participantName: r.participant.fullName,
                participantEmail: r.participant.user?.email ?? null,
                programId: r.programId,
                programName: r.program.name,
                referredAt: r.referredAt,
                registeredAt: r.registeredAt,
                appliedAt: r.appliedAt,
                acceptedAt: r.acceptedAt,
                completedAt: r.completedAt,
                daysToRegister: r.daysToRegister,
                daysToApply: r.daysToApply,
                daysToAccept: r.daysToAccept,
                totalConversionDays: r.totalConversionDays,
            })),
            meta: {
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit),
            },
        };
    }
}
