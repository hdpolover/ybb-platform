
import { Test, TestingModule } from '@nestjs/testing';
import { GetAmbassadorsListHandler } from './get-ambassadors-list.handler';
import { PrismaService } from '../../../../../shared/infrastructure/prisma/prisma.service';
import { GetAmbassadorsListQuery } from '../../commands/ambassador-admin.commands';

const openEdition = (slug: string, name: string) => ({
    slug,
    name,
    startDate: new Date('2027-07-01T00:00:00.000Z'),
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
    registrationOpenDate: null,
    registrationCloseDate: null,
});

// Brand A has two editions, brand B one. Answers the handler's "brands of these
// programmes" lookup (where.id.in) the way the real table would.
const BRAND_OF: Record<string, string> = { 'prog-A1': 'brand-A', 'prog-A2': 'brand-A', 'prog-B1': 'brand-B' };
const brandLookup = ({ where }: any) =>
    Promise.resolve(
        where.id
            ? where.id.in.filter((id: string) => BRAND_OF[id]).map((id: string) => ({ brandId: BRAND_OF[id] }))
            : [],
    );

describe('GetAmbassadorsListHandler', () => {
    let handler: GetAmbassadorsListHandler;
    let prismaService: any;

    const mockPrismaService = {
        ambassador: {
            findMany: jest.fn(),
            count: jest.fn(),
        },
        program: {
            findFirst: jest.fn(),
            findMany: jest.fn(),
        },
    };

    beforeEach(async () => {
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                GetAmbassadorsListHandler,
                { provide: PrismaService, useValue: mockPrismaService },
            ],
        }).compile();

        handler = module.get<GetAmbassadorsListHandler>(GetAmbassadorsListHandler);
        prismaService = module.get<PrismaService>(PrismaService);
        
        jest.clearAllMocks();
        mockPrismaService.program.findMany.mockImplementation(brandLookup);
    });

    it('should be defined', () => {
        expect(handler).toBeDefined();
    });

    it('should return paginated list of ambassadors', async () => {
        const query = new GetAmbassadorsListQuery(undefined, undefined, 1);
        
        // Mock Count
        mockPrismaService.ambassador.count.mockResolvedValue(10);
        
        // Mock Data
        const mockAmbassadors = [
            { id: '1', referralCode: 'ABC', user: { fullName: 'User 1' }, program: { name: 'Prog 1' } },
            { id: '2', referralCode: 'DEF', user: { fullName: 'User 2' }, program: { name: 'Prog 1' } },
        ];
        mockPrismaService.ambassador.findMany.mockResolvedValue(mockAmbassadors);

        const result = await handler.execute(query);

        expect(result.data).toHaveLength(2);
        expect(result.meta.total).toBe(10);
        expect(result.meta.page).toBe(1);
        expect(mockPrismaService.ambassador.findMany).toHaveBeenCalledWith(expect.objectContaining({
            skip: 0,
            take: 20,
        }));
    });

    it('should filter by the brand of programId', async () => {
        // Use a UUID-style id so the handler short-circuits the slug lookup branch
        const programUuid = '11111111-1111-1111-1111-111111111111';
        BRAND_OF[programUuid] = 'brand-A';
        const query = new GetAmbassadorsListQuery(programUuid, undefined, 1);

        mockPrismaService.ambassador.count.mockResolvedValue(5);
        mockPrismaService.ambassador.findMany.mockResolvedValue([]);

        await handler.execute(query);

        expect(mockPrismaService.ambassador.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({
                program: { brandId: { in: ['brand-A'] }, deletedAt: null },
            })
        }));
    });

    it('should filter by search term (referralCode or Name)', async () => {
        const query = new GetAmbassadorsListQuery(undefined, 'doe', 1);

        mockPrismaService.ambassador.count.mockResolvedValue(1);
        mockPrismaService.ambassador.findMany.mockResolvedValue([]);

        await handler.execute(query);

        const expectedWhere = mockPrismaService.ambassador.findMany.mock.calls[0][0].where;
        // Verify OR condition structure (handler searches fullName, referralCode, and user email)
        expect(expectedWhere.OR).toBeDefined();
        expect(expectedWhere.OR.length).toBeGreaterThanOrEqual(2);
    });

    // The two traps the pre-implementation map identified for this route.
    describe('programme scoping', () => {
        beforeEach(() => {
            mockPrismaService.ambassador.findMany.mockResolvedValue([]);
            mockPrismaService.ambassador.count.mockResolvedValue(0);
            // These ids are not UUIDs, so the handler resolves them as slugs: echo them back as ids.
            mockPrismaService.program.findFirst.mockImplementation(({ where }: any) => Promise.resolve({ id: where.slug }));
        });

        // THE hole. An omitted programId used to leave where.programId undefined,
        // which Prisma treats as no condition, so the DEFAULT call listed every
        // ambassador in every brand. A scoped caller must always be narrowed.
        it('narrows to the brands of the caller programmes when no programId is supplied', async () => {
            await handler.execute(new GetAmbassadorsListQuery(undefined, undefined, 1, 20, undefined, undefined, ['prog-A1', 'prog-A2', 'prog-B1']));

            const where = mockPrismaService.ambassador.findMany.mock.calls[0][0].where;
            expect(where.program).toEqual({ brandId: { in: ['brand-A', 'brand-B'] }, deletedAt: null });
            expect(where.programId).toBeUndefined();
        });

        it('reaches the whole brand through one held edition, and no other brand', async () => {
            await handler.execute(new GetAmbassadorsListQuery(undefined, undefined, 1, 20, undefined, undefined, ['prog-A1']));

            const where = mockPrismaService.ambassador.findMany.mock.calls[0][0].where;
            expect(where.program).toEqual({ brandId: { in: ['brand-A'] }, deletedAt: null });
        });

        it('narrows to NOTHING, not everything, for an admin scoped to no programmes', async () => {
            await handler.execute(new GetAmbassadorsListQuery(undefined, undefined, 1, 20, undefined, undefined, []));

            const where = mockPrismaService.ambassador.findMany.mock.calls[0][0].where;
            expect(where.program).toEqual({ brandId: { in: [] }, deletedAt: null });
            expect(mockPrismaService.program.findMany).not.toHaveBeenCalled();
        });

        it('narrows to nothing when the held programmes resolve to no brand', async () => {
            await handler.execute(new GetAmbassadorsListQuery(undefined, undefined, 1, 20, undefined, undefined, ['prog-unknown']));

            const where = mockPrismaService.ambassador.findMany.mock.calls[0][0].where;
            expect(where.program).toEqual({ brandId: { in: [] }, deletedAt: null });
        });

        it('leaves a platform admin unrestricted', async () => {
            await handler.execute(new GetAmbassadorsListQuery(undefined, undefined, 1, 20, undefined, undefined, null));

            const where = mockPrismaService.ambassador.findMany.mock.calls[0][0].where;
            expect(where.program).toBeUndefined();
            expect(where.programId).toBeUndefined();
        });

        // With a programId the list is the programme's BRAND, held edition or not
        // among the ambassador's own home programmes.
        it('with a held programId returns the brand of that programme, not only its own ambassadors', async () => {
            await handler.execute(new GetAmbassadorsListQuery('prog-A2', undefined, 1, 20, undefined, undefined, ['prog-A1', 'prog-A2']));

            const where = mockPrismaService.ambassador.findMany.mock.calls[0][0].where;
            expect(where.program).toEqual({ brandId: { in: ['brand-A'] }, deletedAt: null });
            expect(where.programId).toBeUndefined();
        });

        it('with a programId of an unresolvable brand returns nothing', async () => {
            await handler.execute(new GetAmbassadorsListQuery('prog-gone', undefined, 1, 20, undefined, undefined, null));

            const where = mockPrismaService.ambassador.findMany.mock.calls[0][0].where;
            expect(where.program).toEqual({ brandId: { in: [] }, deletedAt: null });
        });

        it('does not widen a programId the caller does not hold, even inside a brand they hold another programme of', async () => {
            await expect(
                handler.execute(new GetAmbassadorsListQuery('prog-A2', undefined, 1, 20, undefined, undefined, ['prog-A1'])),
            ).rejects.toThrow();
            expect(mockPrismaService.ambassador.findMany).not.toHaveBeenCalled();
        });

        // The second trap: this route accepts a SLUG. Checking the raw value in
        // the controller would have rejected a legitimate slug, so the check
        // happens here, after resolution.
        it('resolves a SLUG before checking it against the caller scope', async () => {
            mockPrismaService.program.findFirst.mockResolvedValue({ id: 'prog-A1' });

            await handler.execute(new GetAmbassadorsListQuery('my-program-slug', undefined, 1, 20, undefined, undefined, ['prog-A1']));

            const where = mockPrismaService.ambassador.findMany.mock.calls[0][0].where;
            expect(where.program).toEqual({ brandId: { in: ['brand-A'] }, deletedAt: null });
        });

        it('refuses an explicit programme outside the caller scope', async () => {
            await expect(
                handler.execute(new GetAmbassadorsListQuery('prog-other', undefined, 1, 20, undefined, undefined, ['p1'])),
            ).rejects.toThrow();
        });

        it('refuses a SLUG that resolves outside the caller scope', async () => {
            mockPrismaService.program.findFirst.mockResolvedValue({ id: 'prog-other' });

            await expect(
                handler.execute(new GetAmbassadorsListQuery('someone-elses-slug', undefined, 1, 20, undefined, undefined, ['p1'])),
            ).rejects.toThrow();
        });
    });

    describe('shareLink', () => {
        const row = (id: string, brandId: string, websiteUrl: string) => ({
            id,
            referralCode: id,
            program: { name: 'Home 2026', slug: 'home-2026', brandId, brand: { websiteUrl } },
        });
        const previousJwtSecret = process.env.JWT_SECRET;

        beforeAll(() => {
            process.env.JWT_SECRET = 'test-secret-for-ambassador-share-token';
        });
        afterAll(() => {
            process.env.JWT_SECRET = previousJwtSecret;
        });

        it('uses the brand open edition and resolves it once per brand, not per row', async () => {
            mockPrismaService.ambassador.count.mockResolvedValue(3);
            mockPrismaService.ambassador.findMany.mockResolvedValue([
                row('11111111-1111-4111-8111-111111111111', 'brand-1', 'https://brand.example/'),
                row('22222222-2222-4222-8222-222222222222', 'brand-1', 'https://brand.example/'),
                row('33333333-3333-4333-8333-333333333333', 'brand-2', 'other.example'),
            ]);
            mockPrismaService.program.findMany.mockImplementation(({ where }: any) =>
                Promise.resolve(where.brandId === 'brand-1' ? [openEdition('home-2027', 'Home 2027')] : []),
            );

            const result = await handler.execute(new GetAmbassadorsListQuery(undefined, undefined, 1));

            const urls = result.data.map((d: any) => new URL(d.shareLink));
            expect(urls[0].origin).toBe('https://brand.example');
            expect(urls[0].pathname).toBe('/programs/home-2027');
            expect(urls[1].pathname).toBe('/programs/home-2027');
            // brand-2 has no open edition and a scheme-less url: home slug
            expect(urls[2].origin).toBe('https://other.example');
            expect(urls[2].pathname).toBe('/programs/home-2026');
            expect(mockPrismaService.program.findMany).toHaveBeenCalledTimes(2);
        });
    });
});

