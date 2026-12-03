import { NotFoundException } from '@nestjs/common';
import { GetAmbassadorReferralsHandler } from './get-ambassador-referrals.handler';
import { GetAmbassadorReferralsQuery } from '../../commands/ambassador-admin.commands';

// Ambassador homed in A2 with referrals in A1 and A2. The mock honours the
// programId filter, so a missing restriction cannot pass.
const referral = (id: string, programId: string) => ({
    id,
    status: 'applied',
    participantId: `part-${id}`,
    participant: { fullName: `Name ${id}`, user: { email: `${id}@x.io` } },
    programId,
    program: { id: programId, name: `Program ${programId}` },
    referredAt: new Date('2026-07-01'),
    registeredAt: null, appliedAt: null, acceptedAt: null, completedAt: null,
    daysToRegister: null, daysToApply: null, daysToAccept: null, totalConversionDays: null,
});
const ROWS = [referral('r1', 'prog-A1'), referral('r2', 'prog-A2'), referral('r3', 'prog-A2')];
const matching = (where: { programId?: { in: string[] } }) =>
    ROWS.filter((r) => !where.programId || where.programId.in.includes(r.programId));

describe('GetAmbassadorReferralsHandler', () => {
    const prisma = {
        ambassador: { findUnique: jest.fn() },
        ambassadorReferral: {
            findMany: jest.fn().mockImplementation(({ where }) => Promise.resolve(matching(where))),
            count: jest.fn().mockImplementation(({ where }) => Promise.resolve(matching(where).length)),
        },
    };
    const handler = new GetAmbassadorReferralsHandler(prisma as never);

    beforeEach(() => {
        prisma.ambassador.findUnique.mockResolvedValue({ id: 'amb-1' });
    });

    it('returns only the held programme rows and count to a scoped admin', async () => {
        const result = await handler.execute(new GetAmbassadorReferralsQuery('amb-1', ['prog-A1']));

        expect(result.data.map((r) => r.id)).toEqual(['r1']);
        expect(result.meta.total).toBe(1);
        expect(prisma.ambassadorReferral.findMany.mock.calls.at(-1)[0].where).toEqual({
            ambassadorId: 'amb-1',
            programId: { in: ['prog-A1'] },
        });
    });

    it('returns every programme to a platform admin (null scope)', async () => {
        const result = await handler.execute(new GetAmbassadorReferralsQuery('amb-1', null));

        expect(result.data.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
        expect(result.meta.total).toBe(3);
        expect(prisma.ambassadorReferral.findMany.mock.calls.at(-1)[0].where).toEqual({ ambassadorId: 'amb-1' });
    });

    it('returns an empty list, not an error, when the admin holds a programme with no referrals', async () => {
        const result = await handler.execute(new GetAmbassadorReferralsQuery('amb-1', ['prog-A3']));

        expect(result.data).toEqual([]);
        expect(result.meta.total).toBe(0);
    });

    it('returns nothing for an empty scope, never everything', async () => {
        const result = await handler.execute(new GetAmbassadorReferralsQuery('amb-1', []));

        expect(result.data).toEqual([]);
        expect(result.meta.total).toBe(0);
    });

    it('404s an unknown ambassador', async () => {
        prisma.ambassador.findUnique.mockResolvedValueOnce(null);

        await expect(handler.execute(new GetAmbassadorReferralsQuery('amb-x', null))).rejects.toThrow(NotFoundException);
    });
});
