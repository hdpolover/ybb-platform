
import { Test, TestingModule } from '@nestjs/testing';
import { GetAmbassadorDashboardHandler } from './get-ambassador-dashboard.handler';
import { PrismaService } from '../../../../../shared/infrastructure/prisma/prisma.service';
import { GetAmbassadorDashboardQuery } from '../get-ambassador-dashboard.query';
import { NotFoundException } from '@nestjs/common';
import { parseAmbassadorShareToken } from '../../utils/ambassador-share-token.util';

const openEdition = (slug: string, name: string) => ({
    slug,
    name,
    startDate: new Date('2027-07-01T00:00:00.000Z'),
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
    registrationOpenDate: null,
    registrationCloseDate: null,
});

describe('GetAmbassadorDashboardHandler', () => {
    let handler: GetAmbassadorDashboardHandler;
    let prismaService: any;
    const previousJwtSecret = process.env.JWT_SECRET;

    const mockPrismaService = {
        ambassador: {
            findUnique: jest.fn(),
        },
        program: {
            findMany: jest.fn(),
        },
    };

    const mockAmbassadorRepo = {}; // Helper if needed, but handler uses Prisma directly now

    beforeAll(() => {
        process.env.JWT_SECRET = 'test-secret-for-ambassador-share-token';
    });

    afterAll(() => {
        process.env.JWT_SECRET = previousJwtSecret;
    });

    beforeEach(async () => {
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                GetAmbassadorDashboardHandler,
                { provide: PrismaService, useValue: mockPrismaService },
                { provide: 'IAmbassadorRepository', useValue: mockAmbassadorRepo }, // Dependency injection filler
            ],
        }).compile();

        handler = module.get<GetAmbassadorDashboardHandler>(GetAmbassadorDashboardHandler);
        prismaService = module.get<PrismaService>(PrismaService);
        
        jest.clearAllMocks();
        mockPrismaService.program.findMany.mockResolvedValue([]);
    });

    it('should be defined', () => {
        expect(handler).toBeDefined();
    });

    it('should return dashboard data with correct shareLink', async () => {
        const query = new GetAmbassadorDashboardQuery('user-1');
        const ambassadorId = '11111111-1111-4111-8111-111111111111';

        mockPrismaService.ambassador.findUnique.mockResolvedValue({
            id: ambassadorId,
            userId: 'user-1',
            referralCode: 'REF123',
            totalReferrals: 5,
            successfulReferrals: 1,
            isActive: true,
            referrals: [
                {
                    id: 'ref-1',
                    status: 'accepted',
                    referredAt: new Date('2026-01-02T00:00:00.000Z'),
                    registeredAt: new Date('2026-01-05T00:00:00.000Z'),
                    appliedAt: new Date('2026-01-08T00:00:00.000Z'),
                    acceptedAt: new Date('2026-01-10T00:00:00.000Z'),
                    completedAt: null,
                    daysToRegister: 3,
                    daysToApply: 6,
                    daysToAccept: 8,
                    totalConversionDays: null,
                    programId: '33333333-3333-4333-8333-333333333333',
                    participant: {
                        id: 'participant-1',
                        fullName: 'Alya Putri',
                    },
                    program: {
                        id: '33333333-3333-4333-8333-333333333333',
                        name: 'YBB Ambassador 2025',
                    },
                },
            ],
            program: {
                name: 'YBB Ambassador 2025',
                slug: 'ybb-ambassador-2025',
                brand: {
                    websiteUrl: 'https://youthbreaktheboundaries.com'
                }
            }
        });

        const result = await handler.execute(query);

        expect(result.id).toBe(ambassadorId);
        expect(result.referralCode).toBe('REF123');
        const shareUrl = new URL(result.shareLink ?? '');
        expect(shareUrl.origin).toBe('https://youthbreaktheboundaries.com');
        expect(shareUrl.pathname).toBe('/programs/ybb-ambassador-2025');
        expect(shareUrl.searchParams.get('r')).toBeTruthy();
        expect(parseAmbassadorShareToken(shareUrl.searchParams.get('r')!)).toBe(ambassadorId);
        expect(result.programName).toBe('YBB Ambassador 2025');
        expect(result.referrals).toEqual([
            expect.objectContaining({
                id: 'ref-1',
                participantId: 'participant-1',
                participantName: 'Alya Putri',
                status: 'accepted',
                daysToAccept: 8,
            }),
        ]);
    });

    it('should handle brand URL without protocol', async () => {
        const query = new GetAmbassadorDashboardQuery('user-2');
        const ambassadorId = '22222222-2222-4222-8222-222222222222';

        mockPrismaService.ambassador.findUnique.mockResolvedValue({
            id: ambassadorId,
            referralCode: 'REF456',
            referrals: [],
            program: {
                slug: 'iys-2025',
                brand: {
                    websiteUrl: 'istanbulyouthsummit.com' // No https://
                }
            }
        });

        const result = await handler.execute(query);
        const shareUrl = new URL(result.shareLink ?? '');
        expect(shareUrl.origin).toBe('https://istanbulyouthsummit.com');
        expect(shareUrl.pathname).toBe('/programs/iys-2025');
        expect(parseAmbassadorShareToken(shareUrl.searchParams.get('r')!)).toBe(ambassadorId);
    });

    it('points the link at the brand open edition and names it in shareProgramName', async () => {
        const ambassadorId = '33333333-3333-4333-8333-333333333333';
        mockPrismaService.ambassador.findUnique.mockResolvedValue({
            id: ambassadorId,
            referralCode: 'REF789',
            referrals: [],
            program: {
                name: 'China Youth Summit 2026',
                slug: 'china-youth-summit-2026',
                brandId: 'brand-1',
                brand: { websiteUrl: 'https://chinayouthsummit.com' },
            },
        });
        mockPrismaService.program.findMany.mockResolvedValue([
            openEdition('china-youth-summit-2027', 'China Youth Summit 2027'),
        ]);

        const result = await handler.execute(new GetAmbassadorDashboardQuery('user-3'));

        expect(new URL(result.shareLink ?? '').pathname).toBe('/programs/china-youth-summit-2027');
        expect(result.shareProgramName).toBe('China Youth Summit 2027');
        expect(result.programName).toBe('China Youth Summit 2026');
        expect(mockPrismaService.program.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ brandId: 'brand-1' }) }),
        );
    });

    it('falls back to the home programme when the brand has no open edition', async () => {
        mockPrismaService.ambassador.findUnique.mockResolvedValue({
            id: '44444444-4444-4444-8444-444444444444',
            referralCode: 'REF000',
            referrals: [],
            program: {
                name: 'China Youth Summit 2026',
                slug: 'china-youth-summit-2026',
                brandId: 'brand-1',
                brand: { websiteUrl: 'https://chinayouthsummit.com/' },
            },
        });

        const result = await handler.execute(new GetAmbassadorDashboardQuery('user-4'));

        const shareUrl = new URL(result.shareLink ?? '');
        expect(shareUrl.origin).toBe('https://chinayouthsummit.com');
        expect(shareUrl.pathname).toBe('/programs/china-youth-summit-2026');
        expect(result.shareProgramName).toBe('China Youth Summit 2026');
    });

    it('should throw NotFoundException if ambassador not found', async () => {
        const query = new GetAmbassadorDashboardQuery('unknown-user');
        mockPrismaService.ambassador.findUnique.mockResolvedValue(null);

        await expect(handler.execute(query)).rejects.toThrow(NotFoundException);
    });
});
