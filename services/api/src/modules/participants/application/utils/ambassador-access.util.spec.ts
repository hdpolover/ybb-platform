import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
    AMBASSADOR_READ_PERMISSIONS,
    AMBASSADOR_WRITE_PERMISSIONS,
    resolveAmbassadorReadScope,
    resolveAmbassadorProgramScope,
    assertAmbassadorAccess,
    assertAmbassadorCreateAccess,
    resolveBrandIdsOfPrograms,
    homeProgramInBrands,
} from './ambassador-access.util';

// One fixture per kind the classifier can return. The 'assigned' persona is the
// one whose absence from the users spec let a live admin lockout through two
// reviews (N17), so it is here and it asserts PASSES as well as refusals - a
// refusal-only test would have passed against that broken code too.
const platformAdmin = {
    accessLevel: 5, canManageAdmins: true, canAssignRoles: true, customPermissions: [],
    role: { name: 'super_admin', permissions: ['platform_access'] },
    adminBrands: [], adminPrograms: [],
};
const brandAdmin = (brandIds: string[]) => ({
    accessLevel: 2, canManageAdmins: false, canAssignRoles: false, customPermissions: [],
    role: { name: 'admin', permissions: [] },
    adminBrands: brandIds.map((brandId) => ({ brandId, permissions: [] })),
    adminPrograms: [],
});
const assignedAdmin = (programIds: string[], permissions: string[] = []) => ({
    accessLevel: 1, canManageAdmins: false, canAssignRoles: false, customPermissions: [],
    role: { name: 'reviewer', permissions },
    adminBrands: [],
    adminPrograms: programIds.map((programId) => ({ programId, permissions: [] })),
});

const actor = { userId: 'u', email: 'a@b.c', brandId: 'brand-1', adminId: 'adm-1' } as never;

type ProgramRow = { id: string; brandId: string; deletedAt?: Date | null };
// Brand A has two editions (A1, A2), brand B one. The program mock honours the
// `id in` / `brandId` / `deletedAt` filters, so a scope bug cannot hide behind a
// mock that returns the same rows whatever it is asked.
const PROGRAMS: ProgramRow[] = [
    { id: 'prog-A1', brandId: 'brand-A' },
    { id: 'prog-A2', brandId: 'brand-A' },
    { id: 'prog-B1', brandId: 'brand-B' },
    { id: 'prog-A-gone', brandId: 'brand-A', deletedAt: new Date('2026-01-01') },
];
const homedIn = (programId: string) => {
    const program = PROGRAMS.find((p) => p.id === programId);
    return { program: program ? { brandId: program.brandId, deletedAt: program.deletedAt ?? null } : null };
};

const makePrisma = (admin: unknown, opts: { ambassador?: unknown } = {}) =>
    ({
        admin: { findUnique: jest.fn().mockResolvedValue(admin) },
        program: {
            findMany: jest.fn().mockImplementation(({ where }: { where: { id: { in: string[] }; brandId?: string; deletedAt?: null } }) =>
                Promise.resolve(
                    PROGRAMS.filter(
                        (p) =>
                            where.id.in.includes(p.id) &&
                            (where.brandId === undefined || p.brandId === where.brandId) &&
                            (where.deletedAt === undefined || !p.deletedAt),
                    ).map((p) => ({ id: p.id, brandId: p.brandId })),
                ),
            ),
            findUnique: jest.fn().mockImplementation(({ where }: { where: { id: string } }) =>
                Promise.resolve({ id: where.id, brandId: 'brand-A', name: 'P', deletedAt: null }),
            ),
        },
        // `in`, not `??`: passing an explicit null must mean "no such
        // ambassador", and `null ?? default` would silently hand back the default.
        ambassador: {
            findFirst: jest.fn().mockResolvedValue('ambassador' in opts ? opts.ambassador : homedIn('prog-A1')),
        },
    }) as never;

describe('resolveAmbassadorProgramScope', () => {
    it('returns null for a platform admin, meaning no restriction', async () => {
        await expect(resolveAmbassadorProgramScope(makePrisma(platformAdmin), actor)).resolves.toBeNull();
    });

    // Brand rows grant nothing (owner policy 2026-11-19): no brand expands to its programmes.
    it('never expands a brand row into the programmes of that brand', async () => {
        const prisma = makePrisma(brandAdmin(['brand-A', 'brand-B']));

        await expect(resolveAmbassadorProgramScope(prisma, actor)).resolves.toEqual([]);
    });

    it('keeps an admin with a brand row at exactly their explicit programme grants', async () => {
        const admin = { ...brandAdmin(['brand-A']), adminPrograms: [{ programId: 'p-extra', permissions: [] }] };
        const prisma = makePrisma(admin);

        await expect(resolveAmbassadorProgramScope(prisma, actor)).resolves.toEqual(['p-extra']);
    });

    it('returns a program-scoped admin their own programme list', async () => {
        await expect(
            resolveAmbassadorProgramScope(makePrisma(assignedAdmin(['p9', 'p10'])), actor),
        ).resolves.toEqual(['p9', 'p10']);
    });

    // An empty list must stay an empty list. If a caller mistook it for "no
    // restriction" the route would return every brand - the exact shape that
    // made the users list leak when its parameter was simply omitted.
    it('returns an EMPTY list, never null, for an admin scoped to nothing', async () => {
        await expect(resolveAmbassadorProgramScope(makePrisma(assignedAdmin([])), actor)).resolves.toEqual([]);
    });

    it('fails closed to an empty list when the caller has no admin record', async () => {
        await expect(resolveAmbassadorProgramScope(makePrisma(null), actor)).resolves.toEqual([]);
    });
});

describe('resolveBrandIdsOfPrograms', () => {
    it('maps programmes to their distinct brands', async () => {
        await expect(resolveBrandIdsOfPrograms(makePrisma(null), ['prog-A1', 'prog-A2', 'prog-B1'])).resolves.toEqual(['brand-A', 'brand-B']);
    });

    it('returns [] for no programmes without querying', async () => {
        const prisma = makePrisma(null);
        await expect(resolveBrandIdsOfPrograms(prisma, [])).resolves.toEqual([]);
        expect((prisma as any).program.findMany).not.toHaveBeenCalled();
    });

    it('ignores unknown and soft-deleted programmes', async () => {
        await expect(resolveBrandIdsOfPrograms(makePrisma(null), ['nope', 'prog-A-gone'])).resolves.toEqual([]);
    });
});

describe('homeProgramInBrands', () => {
    it('filters on live programmes of the brands, and an empty brand list stays an empty IN', () => {
        expect(homeProgramInBrands(['brand-A'])).toEqual({ brandId: { in: ['brand-A'] }, deletedAt: null });
        expect(homeProgramInBrands([])).toEqual({ brandId: { in: [] }, deletedAt: null });
    });
});

describe('assertAmbassadorAccess', () => {
    const access = (admin: unknown, ambassador?: unknown) =>
        assertAmbassadorAccess(
            makePrisma(admin, ambassador === undefined ? {} : { ambassador }),
            actor,
            'amb-1',
        ).then(() => undefined);

    it('lets a platform admin act on any ambassador', async () => {
        await expect(access(platformAdmin, homedIn('prog-B1'))).resolves.toBeUndefined();
    });

    it('lets a program-scoped admin act on an ambassador homed in their programme', async () => {
        await expect(access(assignedAdmin(['prog-A1']), homedIn('prog-A1'))).resolves.toBeUndefined();
    });

    // The owner decision of 2026-12-03: holding A1 reaches the ambassadors of the
    // whole brand, including one created under another edition (A2).
    it('lets an admin holding A1 reach an ambassador homed in A2 of the same brand', async () => {
        await expect(access(assignedAdmin(['prog-A1']), homedIn('prog-A2'))).resolves.toBeUndefined();
    });

    // 404 rather than 403 on purpose: a 403 confirms the id exists, which turns
    // these id-keyed routes into a cross-brand existence oracle.
    it('answers 404, not 403, for an ambassador homed in a brand the caller holds nothing in', async () => {
        await expect(access(assignedAdmin(['prog-A1']), homedIn('prog-B1'))).rejects.toThrow(NotFoundException);
    });

    it('404s an admin who only holds a programme of another brand', async () => {
        await expect(access(assignedAdmin(['prog-B1']), homedIn('prog-A1'))).rejects.toThrow(NotFoundException);
    });

    it('404s a brand-row admin: a brand row grants no programme, so no brand', async () => {
        await expect(access(brandAdmin(['brand-A']), homedIn('prog-A1'))).rejects.toThrow(NotFoundException);
    });

    it('answers 404 for an ambassador that does not exist (or is soft-deleted)', async () => {
        await expect(access(assignedAdmin(['prog-A1']), null)).rejects.toThrow(NotFoundException);
    });

    it('answers 404 when the ambassador programme cannot be resolved', async () => {
        await expect(access(assignedAdmin(['prog-A1']), { program: null })).rejects.toThrow(NotFoundException);
    });

    it('answers 404 when the ambassador home programme is soft-deleted', async () => {
        await expect(access(assignedAdmin(['prog-A1']), homedIn('prog-A-gone'))).rejects.toThrow(NotFoundException);
    });

    it('answers 404 when the ambassador programme has no brand', async () => {
        await expect(
            access(assignedAdmin(['prog-A1']), { program: { brandId: null, deletedAt: null } }),
        ).rejects.toThrow(NotFoundException);
    });

    it('reaches nothing with an empty scope', async () => {
        await expect(access(assignedAdmin([]), homedIn('prog-A1'))).rejects.toThrow(NotFoundException);
    });

    it('reaches nothing when the caller has no admin record', async () => {
        await expect(access(null, homedIn('prog-A1'))).rejects.toThrow(NotFoundException);
    });

    it('returns the held programme ids for a scoped admin and null for platform', async () => {
        const prisma = makePrisma(assignedAdmin(['prog-A1']), { ambassador: homedIn('prog-A2') });
        await expect(assertAmbassadorAccess(prisma, actor, 'amb-1')).resolves.toEqual(['prog-A1']);
        await expect(assertAmbassadorAccess(makePrisma(platformAdmin), actor, 'amb-1')).resolves.toBeNull();
    });

    // A missing ambassador and one in another brand must cost the same queries,
    // or the extra lookup is a timing signal for existence.
    it('runs the same queries for a missing ambassador as for one in another brand', async () => {
        const run = async (ambassador: unknown) => {
            const prisma = makePrisma(assignedAdmin(['prog-A1']), { ambassador }) as any;
            await assertAmbassadorAccess(prisma, actor, 'amb-1').catch(() => undefined);
            return [
                prisma.admin.findUnique.mock.calls.length,
                prisma.program.findMany.mock.calls.length,
                prisma.ambassador.findFirst.mock.calls.length,
            ];
        };

        expect(await run(null)).toEqual(await run(homedIn('prog-B1')));
    });

    it('does not count a held programme that is soft-deleted', async () => {
        await expect(access(assignedAdmin(['prog-A-gone']), homedIn('prog-A1'))).rejects.toThrow(NotFoundException);
    });
});

describe('assertAmbassadorCreateAccess', () => {
    it('lets a program-scoped admin with participants:write create in a programme they hold', async () => {
        await expect(
            assertAmbassadorCreateAccess(makePrisma(assignedAdmin(['prog-1'], ['participants:write'])), actor, 'prog-1'),
        ).resolves.toBeUndefined();
    });

    it('refuses an in-scope admin without a write permission with 403', async () => {
        await expect(
            assertAmbassadorCreateAccess(makePrisma(assignedAdmin(['prog-1'], ['participants:read'])), actor, 'prog-1'),
        ).rejects.toThrow(ForbiddenException);
    });

    it('lets a platform admin create without any program grant', async () => {
        await expect(assertAmbassadorCreateAccess(makePrisma(platformAdmin), actor, 'prog-1')).resolves.toBeUndefined();
    });

    // This route mints and emails login credentials, so an unchecked programme
    // id in the body is account creation inside someone else's brand.
    it('refuses a programme the caller does not hold', async () => {
        await expect(
            assertAmbassadorCreateAccess(makePrisma(assignedAdmin(['prog-other'])), actor, 'prog-1'),
        ).rejects.toThrow(NotFoundException);
    });

    it('refuses an admin with no assignments at all', async () => {
        await expect(
            assertAmbassadorCreateAccess(makePrisma(assignedAdmin([])), actor, 'prog-1'),
        ).rejects.toThrow(NotFoundException);
    });
});

describe('assertAmbassadorAccess with write permissions', () => {
    const check = (admin: unknown, ambassador: unknown = homedIn('prog-A1')) =>
        assertAmbassadorAccess(makePrisma(admin, { ambassador }), actor, 'amb-1', AMBASSADOR_WRITE_PERMISSIONS).then(() => undefined);

    // The grant sits on the admin's programme row, not on the role.
    const withGrant = (grants: { programId: string; permissions: string[] }[]) => ({
        ...assignedAdmin(grants.map((g) => g.programId)),
        adminPrograms: grants,
    });

    it('passes an in-scope admin holding participants:write', async () => {
        await expect(check(assignedAdmin(['prog-A1'], ['participants:write']))).resolves.toBeUndefined();
    });

    it('refuses an in-scope admin without it with 403', async () => {
        await expect(check(assignedAdmin(['prog-A1'], ['applications:write']))).rejects.toThrow(ForbiddenException);
    });

    it('keeps the 404 for an out-of-scope ambassador', async () => {
        await expect(check(assignedAdmin(['prog-B1'], ['participants:write']))).rejects.toThrow(NotFoundException);
    });

    it('passes a platform admin', async () => {
        await expect(check(platformAdmin)).resolves.toBeUndefined();
    });

    it('lets write on A1 act on an ambassador homed in A2 of the same brand', async () => {
        const admin = withGrant([{ programId: 'prog-A1', permissions: ['participants:write'] }]);
        await expect(check(admin, homedIn('prog-A2'))).resolves.toBeUndefined();
    });

    it('passes when only ONE of several held programmes in the brand carries the permission', async () => {
        const admin = withGrant([
            { programId: 'prog-A1', permissions: ['participants:read'] },
            { programId: 'prog-A2', permissions: ['participants:write'] },
        ]);
        await expect(check(admin, homedIn('prog-A1'))).resolves.toBeUndefined();
    });

    // Reaches brand A through A1 (read only) while holding write on brand B:
    // the write grant on another brand must not count.
    it('refuses with 403 when write is only held on a programme of a different brand', async () => {
        const admin = withGrant([
            { programId: 'prog-A1', permissions: ['participants:read'] },
            { programId: 'prog-B1', permissions: ['participants:write'] },
        ]);
        await expect(check(admin, homedIn('prog-A2'))).rejects.toThrow(ForbiddenException);
    });

    it('404s, not 403, when write is held only in another brand and nothing in this one', async () => {
        const admin = withGrant([{ programId: 'prog-B1', permissions: ['participants:write'] }]);
        await expect(check(admin, homedIn('prog-A1'))).rejects.toThrow(NotFoundException);
    });
});

describe('AMBASSADOR_READ_PERMISSIONS', () => {
    it('is a superset of the write set: anyone who can write can read', () => {
        expect(AMBASSADOR_READ_PERMISSIONS).toEqual(expect.arrayContaining([...AMBASSADOR_WRITE_PERMISSIONS]));
    });

    // Mirrors menuPermissionRules.ambassadors in the admin dashboard, which owns
    // every screen that calls the read routes.
    it('equals the dashboard ambassadors menu rule', () => {
        expect([...AMBASSADOR_READ_PERMISSIONS].sort()).toEqual(['participants:read', 'participants:write', 'program:write']);
    });
});

describe('assertAmbassadorAccess with read permissions', () => {
    const check = (admin: unknown, ambassador: unknown = homedIn('prog-A1')) =>
        assertAmbassadorAccess(makePrisma(admin, { ambassador }), actor, 'amb-1', AMBASSADOR_READ_PERMISSIONS).then(() => undefined);

    it('refuses a holder of the programme with no read permission with 403', async () => {
        await expect(check(assignedAdmin(['prog-A1'], ['review:read', 'applications:read']))).rejects.toThrow(ForbiddenException);
    });

    it.each(['participants:read', 'participants:write', 'program:write'])('passes with %s', async (permission) => {
        await expect(check(assignedAdmin(['prog-A1'], [permission]))).resolves.toBeUndefined();
    });

    // Status must not depend on permissions for an out-of-brand id, or the
    // route becomes a cross-brand existence oracle.
    it.each([[[]], [['participants:read']], [['participants:write']]])('404s, never 403, for another brand whatever the permissions (%j)', async (permissions) => {
        await expect(check(assignedAdmin(['prog-A1'], permissions), homedIn('prog-B1'))).rejects.toThrow(NotFoundException);
    });

    it('counts a read grant on a held programme of the same brand, not of another brand', async () => {
        const grants = (list: { programId: string; permissions: string[] }[]) => ({ ...assignedAdmin(list.map((g) => g.programId)), adminPrograms: list });
        await expect(check(grants([{ programId: 'prog-A1', permissions: [] }, { programId: 'prog-A2', permissions: ['participants:read'] }]))).resolves.toBeUndefined();
        await expect(check(grants([{ programId: 'prog-A1', permissions: [] }, { programId: 'prog-B1', permissions: ['participants:read'] }]))).rejects.toThrow(ForbiddenException);
    });

    it('passes a platform admin', async () => {
        await expect(check(platformAdmin)).resolves.toBeUndefined();
    });

    // The returned ids scope the referral rows (participant names and emails).
    // Read on A1 opens the ambassador, which is brand-wide, but must not open
    // the participants of A2, where the caller holds a grant without read.
    it('returns only the held programmes that carry a read permission', async () => {
        const admin = {
            ...assignedAdmin(['prog-A1', 'prog-A2']),
            adminPrograms: [
                { programId: 'prog-A1', permissions: ['participants:read'] },
                { programId: 'prog-A2', permissions: ['review:read'] },
            ],
        };
        const scope = await assertAmbassadorAccess(makePrisma(admin, { ambassador: homedIn('prog-A2') }), actor, 'amb-1', AMBASSADOR_READ_PERMISSIONS);
        expect(scope).toEqual(['prog-A1']);
    });

    it('returns every held programme when the role itself carries a read permission, and null for platform', async () => {
        const prisma = makePrisma(assignedAdmin(['prog-A1', 'prog-A2'], ['participants:read']), { ambassador: homedIn('prog-A1') });
        await expect(assertAmbassadorAccess(prisma, actor, 'amb-1', AMBASSADOR_READ_PERMISSIONS)).resolves.toEqual(['prog-A1', 'prog-A2']);
        await expect(assertAmbassadorAccess(makePrisma(platformAdmin, { ambassador: homedIn('prog-A1') }), actor, 'amb-1', AMBASSADOR_READ_PERMISSIONS)).resolves.toBeNull();
    });
});

describe('resolveAmbassadorReadScope', () => {
    const grants = (list: { programId: string; permissions: string[] }[]) => ({ ...assignedAdmin(list.map((g) => g.programId)), adminPrograms: list });

    it('returns null for a platform admin, meaning no restriction', async () => {
        await expect(resolveAmbassadorReadScope(makePrisma(platformAdmin), actor)).resolves.toBeNull();
    });

    it('keeps only the held programmes that carry a read permission', async () => {
        const admin = grants([
            { programId: 'prog-A1', permissions: ['participants:read'] },
            { programId: 'prog-B1', permissions: ['review:read'] },
        ]);
        await expect(resolveAmbassadorReadScope(makePrisma(admin), actor)).resolves.toEqual(['prog-A1']);
    });

    it('keeps every held programme when the role itself carries a read permission', async () => {
        await expect(
            resolveAmbassadorReadScope(makePrisma(assignedAdmin(['prog-A1', 'prog-B1'], ['participants:write'])), actor),
        ).resolves.toEqual(['prog-A1', 'prog-B1']);
    });

    it('403s when no held programme carries a read permission', async () => {
        await expect(
            resolveAmbassadorReadScope(makePrisma(assignedAdmin(['prog-A1', 'prog-B1'], ['review:read'])), actor),
        ).rejects.toThrow(ForbiddenException);
    });

    it('403s an admin scoped to nothing and an unknown principal', async () => {
        await expect(resolveAmbassadorReadScope(makePrisma(assignedAdmin([])), actor)).rejects.toThrow(ForbiddenException);
        await expect(resolveAmbassadorReadScope(makePrisma(null), actor)).rejects.toThrow(ForbiddenException);
    });
});
