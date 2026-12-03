import { Test, TestingModule } from '@nestjs/testing';
import { StatsService } from './stats.service';
import { PrismaReadService } from '../../shared/infrastructure/prisma/prisma-read.service';
import { CacheService } from '../../shared/infrastructure/cache/cache.service';
import { StatSection } from './dto/get-stats.dto';

describe('StatsService', () => {
  let service: StatsService;
  const mockPrismaService = {
    brand: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    program: {
      findUnique: jest.fn(),
      count: jest.fn(),
      findMany: jest.fn(),
    },
    user: {
      count: jest.fn(),
    },
    participant: {
      count: jest.fn(),
      groupBy: jest.fn(),
    },
    participantApplication: {
      count: jest.fn(),
      findMany: jest.fn(),
      groupBy: jest.fn(),
    },
    applicationInvoice: {
      findMany: jest.fn(),
    },
    ambassador: {
      count: jest.fn(),
      findMany: jest.fn(),
    },
    ambassadorReferral: {
      count: jest.fn(),
    },
    $queryRaw: jest.fn(),
  };
  const mockCacheService = {
    get: jest.fn(),
    set: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StatsService,
        { provide: PrismaReadService, useValue: mockPrismaService },
        { provide: CacheService, useValue: mockCacheService },
      ],
    }).compile();

    service = module.get<StatsService>(StatsService);
    jest.clearAllMocks();
  });

  it('returns impact stats using normalized distinct countries', async () => {
    mockPrismaService.brand.findUnique.mockResolvedValue({ id: 'brand-1' });
    mockCacheService.get.mockResolvedValue(null);
    mockPrismaService.participant.count.mockResolvedValue(120);
    mockPrismaService.participant.groupBy.mockResolvedValue([
      { originCountry: 'ID', _count: { id: 40 } },
      { originCountry: 'Indonesia', _count: { id: 20 } },
      { originCountry: 'JP', _count: { id: 10 } },
      { originCountry: null, _count: { id: 5 } },
    ]);
    mockPrismaService.participantApplication.count.mockResolvedValue(32);

    const result = await service.getStats({
      brandId: 'brand-1',
      sections: [StatSection.IMPACT],
    });

    expect(result.impact).toEqual({
      total_participants: 120,
      total_countries: 2,
      alumni: 32,
    });
  });

  it('returns geography stats with distinct-country total from raw SQL', async () => {
    mockPrismaService.brand.findUnique.mockResolvedValue({ id: 'brand-1' });
    mockCacheService.get.mockResolvedValue(null);
    mockPrismaService.participant.count.mockResolvedValue(10);
    mockPrismaService.participant.groupBy.mockResolvedValue([
      { originCountry: 'ID', _count: { id: 4 } },
      { originCountry: 'Indonesia', _count: { id: 2 } },
      { originCountry: 'JP', _count: { id: 2 } },
      { originCountry: '', _count: { id: 1 } },
    ]);

    const result = await service.getStats({
      brandId: 'brand-1',
      sections: [StatSection.GEOGRAPHY],
      page: 1,
      limit: 2,
    });

    expect(result.geography).toEqual({
      items: [
        { country: 'Indonesia', participants: 6, percentage: 60 },
        { country: 'Japan', participants: 2, percentage: 20 },
      ],
      meta: {
        total: 2,
        page: 1,
        limit: 2,
        totalPages: 1,
      },
    });
  });

  it('returns dashboard funnel stats for registered users, started forms, and submitted applications', async () => {
    mockPrismaService.program.findUnique.mockResolvedValue({
      id: 'program-1',
      brandId: 'brand-1',
      status: 'published',
      isActive: true,
      registrationCloseDate: new Date('2026-07-15T07:00:00.000Z'),
      endDate: null,
    });
    mockPrismaService.participantApplication.findMany.mockResolvedValue([
      {
        createdAt: new Date(),
        lastEditedAt: null,
        submittedAt: null,
        status: 'draft',
        participant: {
          gender: 'female',
          birthdate: new Date('2004-04-02'),
          originCountry: 'ID',
          nationality: 'Indonesia',
          profileCompletedAt: null,
        },
      },
      {
        createdAt: new Date('2026-05-05T00:00:00.000Z'),
        lastEditedAt: new Date('2026-05-05T10:00:00.000Z'),
        submittedAt: null,
        status: 'draft',
        participant: {
          gender: 'male',
          birthdate: new Date('2001-06-12'),
          originCountry: 'JP',
          nationality: 'Japan',
          profileCompletedAt: new Date('2026-05-05T09:00:00.000Z'),
        },
      },
      {
        createdAt: new Date('2026-05-04T00:00:00.000Z'),
        lastEditedAt: new Date('2026-05-04T08:00:00.000Z'),
        submittedAt: new Date('2026-05-04T09:00:00.000Z'),
        status: 'submitted',
        participant: {
          gender: null,
          birthdate: null,
          originCountry: null,
          nationality: '',
          profileCompletedAt: new Date('2026-05-04T08:00:00.000Z'),
        },
      },
    ]);
    mockPrismaService.ambassador.count
      .mockResolvedValueOnce(5)
      .mockResolvedValueOnce(4);
    mockPrismaService.ambassadorReferral.count.mockResolvedValue(2);
    mockPrismaService.ambassador.findMany.mockResolvedValue([
      {
        fullName: 'Alya Putri',
        institution: 'Tokyo University',
        successfulReferrals: 2,
        totalReferrals: 3,
        _count: { referrals: 3 },
        user: {
          participant: {
            originCountry: 'ID',
            nationality: 'Indonesia',
          },
        },
      },
    ]);

    const result = await service.getAdminProgramDashboard('program-1');

    expect(result.kpis).toEqual({
      registeredUsers: 3,
      registrationsToday: 1,
      formsStarted: 2,
      submittedApplications: 1,
      registeredOnly: 1,
      totalAmbassadors: 5,
      activeAmbassadors: 4,
      referredParticipants: 2,
      referredParticipantsPercent: 66.7,
      programStatus: 'active',
      programStatusDate: '2026-07-15T07:00:00.000Z',
    });
    expect(result.topAmbassadors).toEqual([
      { name: 'Alya Putri', country: 'Indonesia', referrals: 3 },
    ]);
    // Counts and leaderboard are by the programme's BRAND, not its home programme.
    const brandWhere = { deletedAt: null, program: { brandId: 'brand-1', deletedAt: null } };
    expect(mockPrismaService.ambassador.count).toHaveBeenNthCalledWith(1, { where: brandWhere });
    expect(mockPrismaService.ambassador.count).toHaveBeenNthCalledWith(2, { where: { ...brandWhere, isActive: true } });
    expect(mockPrismaService.ambassador.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: brandWhere }));
    expect(result.nationalities).toEqual([
      { country: 'Indonesia', count: 1 },
      { country: 'Japan', count: 1 },
    ]);
    expect(result.gender).toEqual([
      { name: 'Female', value: 1 },
      { name: 'Male', value: 1 },
      { name: 'Unknown', value: 1 },
    ]);
  });

  it('ranks the leaderboard by referrals attributed to this programme, not by lifetime numbers', async () => {
    mockPrismaService.program.findUnique.mockResolvedValue({
      id: 'program-2', brandId: 'brand-1', status: 'published', isActive: true,
      registrationCloseDate: null, endDate: null,
    });
    mockPrismaService.participantApplication.findMany.mockResolvedValue([]);
    mockPrismaService.ambassador.count.mockResolvedValue(2);
    mockPrismaService.ambassadorReferral.count.mockResolvedValue(0);
    const row = (fullName: string, successful: number, here: number) => ({
      fullName, institution: 'Uni', successfulReferrals: successful, totalReferrals: successful,
      _count: { referrals: here }, user: { participant: null },
    });
    // Query order is lifetime-desc: last year's ambassador first.
    mockPrismaService.ambassador.findMany.mockResolvedValue([
      row('Last Year', 50, 0), row('This Year', 4, 4), row('Also This Year', 3, 4),
    ]);

    const result = await service.getAdminProgramDashboard('program-2');

    expect(result.topAmbassadors.map((a) => a.name)).toEqual(['This Year', 'Also This Year', 'Last Year']);
    // The shown number is the one attributed to this programme, not lifetime.
    expect(result.topAmbassadors.map((a) => a.referrals)).toEqual([4, 4, 0]);
  });

  it('groups paid invoices by country and fee-stage tier for the payments tab', async () => {
    mockPrismaService.program.findUnique.mockResolvedValue({ id: 'program-1', usdInIdr: 15500 });
    mockPrismaService.participantApplication.findMany.mockResolvedValue([
      { id: 'app-1', status: 'accepted', applicationCategory: 'general', submittedAt: new Date(), lastEditedAt: new Date(), participant: { educationLevel: null, institution: null, originCountry: 'ID', nationality: 'Indonesia', profileCompletedAt: new Date() } },
      { id: 'app-2', status: 'accepted', applicationCategory: 'general', submittedAt: new Date(), lastEditedAt: new Date(), participant: { educationLevel: null, institution: null, originCountry: 'ID', nationality: 'Indonesia', profileCompletedAt: new Date() } },
      { id: 'app-3', status: 'accepted', applicationCategory: 'general', submittedAt: new Date(), lastEditedAt: new Date(), participant: { educationLevel: null, institution: null, originCountry: 'JP', nationality: 'Japan', profileCompletedAt: new Date() } },
    ]);
    mockPrismaService.applicationInvoice.findMany.mockResolvedValue([
      {
        applicationId: 'app-1', amount: 50, currency: 'USD', status: 'paid', paymentMethod: 'card', paidAt: new Date(), exchangeRateSnapshot: null,
        pricingTier: { name: 'Registration Fee', feeType: 'registration_fee' },
        application: { participant: { originCountry: 'ID', nationality: 'Indonesia' } },
      },
      {
        applicationId: 'app-1', amount: 200, currency: 'USD', status: 'paid', paymentMethod: 'card', paidAt: new Date(), exchangeRateSnapshot: null,
        pricingTier: { name: 'Program Fee Installment 1', feeType: 'program_fee_1' },
        application: { participant: { originCountry: 'ID', nationality: 'Indonesia' } },
      },
      {
        applicationId: 'app-2', amount: 50, currency: 'USD', status: 'paid', paymentMethod: 'card', paidAt: new Date(), exchangeRateSnapshot: null,
        pricingTier: { name: 'Registration Fee', feeType: 'registration_fee' },
        application: { participant: { originCountry: 'ID', nationality: 'Indonesia' } },
      },
      {
        applicationId: 'app-3', amount: 50, currency: 'USD', status: 'unpaid', paymentMethod: null, paidAt: null, exchangeRateSnapshot: null,
        pricingTier: { name: 'Registration Fee', feeType: 'registration_fee' },
        application: { participant: { originCountry: 'JP', nationality: 'Japan' } },
      },
    ]);

    const result = await service.getAdminProgramAnalytics('program-1');

    expect(result.payments.paidCountriesByTier).toEqual({
      tiers: [
        { key: 'Registration Fee', label: 'Registration Fee', feeType: 'registration_fee' },
        { key: 'Program Fee Installment 1', label: 'Program Fee Installment 1', feeType: 'program_fee_1' },
      ],
      rows: [
        {
          country: 'Indonesia',
          total: 3,
          byTier: { 'Registration Fee': 2, 'Program Fee Installment 1': 1 },
        },
      ],
    });
  });

  describe('getAdminAnalytics - new_this_month WIB anchor', () => {
    const ORIGINAL_TZ = process.env.TZ;

    beforeEach(() => {
      // Best-effort: intended to make the OLD server-local-midnight bug
      // reproduce even on a machine whose ambient TZ is already WIB. In
      // practice this does NOT reliably repoint `Date`'s local-time methods
      // inside an already-running Jest worker (V8/ICU caches the process's
      // local offset before this line runs), so on a dev box whose OS
      // timezone is already Asia/Jakarta, the pre-fix code coincidentally
      // computes the right answer too and this test can't tell old from new.
      // It still correctly guards the fixed behavior (startOfWibMonth is
      // pure offset arithmetic, not ambient-TZ-dependent) on any machine,
      // and correctly discriminates in a real UTC-ambient environment
      // (the prod/CI default this bug report is about).
      process.env.TZ = 'UTC';
      // "Now" = 2026-08-31T23:10:00Z = 1 Sept 06:10 WIB: already inside
      // September in WIB terms, but still 31 August by UTC/server-local time.
      jest.useFakeTimers().setSystemTime(new Date('2026-08-31T23:10:00.000Z'));

      mockCacheService.get.mockResolvedValue(null);
      mockCacheService.set.mockResolvedValue(undefined);
      mockPrismaService.program.count.mockResolvedValue(0);
      mockPrismaService.program.findMany.mockResolvedValue([]);
      mockPrismaService.participantApplication.count.mockResolvedValue(0);
      mockPrismaService.participantApplication.groupBy.mockResolvedValue([]);
      mockPrismaService.participant.count.mockResolvedValue(0);
      mockPrismaService.user.count.mockResolvedValue(0);
    });

    afterEach(() => {
      jest.useRealTimers();
      process.env.TZ = ORIGINAL_TZ;
    });

    it('anchors the "new users this month" cutoff to WIB month start, not server-local midnight', async () => {
      await service.getAdminAnalytics();

      const newUsersCall = mockPrismaService.user.count.mock.calls.find(
        (call) => (call[0] as { where?: { createdAt?: unknown } })?.where?.createdAt,
      );
      expect(newUsersCall).toBeDefined();

      const gte = (newUsersCall![0] as { where: { createdAt: { gte: Date } } }).where.createdAt.gte;

      // WIB month start for "1 Sept 06:10 WIB" is WIB midnight on 1 Sept,
      // i.e. 2026-08-31T17:00:00Z. The broken server-local-UTC version
      // anchored to 2026-08-01T00:00:00Z, still thinking it was August.
      expect(gte.toISOString()).toBe('2026-08-31T17:00:00.000Z');
    });

    it('counts every brand when no brandId is given and leaves out soft-deleted rows', async () => {
      mockPrismaService.program.findMany.mockClear();
      mockPrismaService.participantApplication.count.mockClear();
      mockPrismaService.participantApplication.groupBy.mockClear();
      mockPrismaService.participant.count.mockClear();

      await service.getAdminAnalytics();

      // The Prisma soft-delete extension does not cover count/groupBy/_count.
      const applicationWhere = { program: { deletedAt: null }, deletedAt: null };
      expect(mockPrismaService.participantApplication.count).toHaveBeenCalledWith({ where: applicationWhere });
      expect(mockPrismaService.participantApplication.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({ where: applicationWhere }),
      );
      expect(mockPrismaService.participant.count).toHaveBeenCalledWith({
        where: { user: { deletedAt: null }, deletedAt: null },
      });
      expect(mockPrismaService.program.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            _count: { select: { applications: { where: { deletedAt: null } } } },
          }),
        }),
      );
    });
  });
});
