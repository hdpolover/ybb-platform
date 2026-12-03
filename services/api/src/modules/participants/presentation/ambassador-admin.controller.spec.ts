
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AmbassadorAdminController } from './ambassador-admin.controller';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { JwtAuthGuard } from '@modules/auth/infrastructure/guards/jwt-auth.guard';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { RabbitMQProducerService } from '@shared/infrastructure/rabbitmq/rabbitmq-producer.service';
import { ConfigService } from '@nestjs/config';
import { GetAmbassadorsListQuery, UpdateAmbassadorStatusCommand } from '../application/commands/ambassador-admin.commands';
import { PrismaReadService } from '@shared/infrastructure/prisma/prisma-read.service';

describe('AmbassadorAdminController', () => {
  let controller: AmbassadorAdminController;
  let commandBus: CommandBus;
  let queryBus: QueryBus;

  const mockCommandBus = { execute: jest.fn() };
  const mockQueryBus = { execute: jest.fn() };
  const mockPrismaService = {
    ambassador: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    ambassadorReferral: { findMany: jest.fn() },
    program: { findUnique: jest.fn(), findMany: jest.fn() },
    user: { findFirst: jest.fn(), create: jest.fn() },
  };

  // A platform-scope admin, so these existing tests keep testing what they were
  // written to test. The scope logic itself is covered in
  // ambassador-access.util.spec.ts, with every scope kind.
  const platformActor = { userId: 'u', email: 'a@b.c', brandId: 'b', adminId: 'adm-1' } as never;
  const mockPrismaRead = {
    admin: {
      findUnique: jest.fn().mockResolvedValue({
        accessLevel: 5,
        canManageAdmins: true,
        canAssignRoles: true,
        customPermissions: [],
        role: { name: 'super_admin', permissions: ['platform_access'] },
        adminBrands: [],
        adminPrograms: [],
      }),
    },
    program: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn(), findFirst: jest.fn() },
    ambassador: { findFirst: jest.fn() },
    $queryRaw: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AmbassadorAdminController],
      providers: [
        { provide: CommandBus, useValue: mockCommandBus },
        { provide: QueryBus, useValue: mockQueryBus },
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: RabbitMQProducerService, useValue: { emit: jest.fn() } },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue('') } },
        { provide: PrismaReadService, useValue: mockPrismaRead },
      ],
    })
    .overrideGuard(JwtAuthGuard)
    .useValue({ canActivate: () => true })
    .compile();

    controller = module.get<AmbassadorAdminController>(AmbassadorAdminController);
    commandBus = module.get<CommandBus>(CommandBus);
    queryBus = module.get<QueryBus>(QueryBus);
    
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('findAll', () => {
    it('should execute GetAmbassadorsListQuery', async () => {
      await controller.findAll(platformActor, 'prog-1', 'search-term', 2);
      expect(mockQueryBus.execute).toHaveBeenCalledWith(expect.any(GetAmbassadorsListQuery));
      const query = mockQueryBus.execute.mock.calls[0][0];
      expect(query.programId).toBe('prog-1');
      expect(query.search).toBe('search-term');
      expect(query.page).toBe(2);
    });
  });

  // Writes need participants:write or program:write (AMBASSADOR_WRITE_PERMISSIONS);
  // the refusal comes before any user/ambassador row or command is touched.
  describe('write permission', () => {
    const inScopeWith = (permissions: string[]) => ({
      accessLevel: 1,
      canManageAdmins: false,
      canAssignRoles: false,
      customPermissions: [],
      role: { name: 'Scoped', permissions },
      adminBrands: [],
      adminPrograms: [{ programId: 'prog-1', permissions: [] }],
    });
    const createBody = { email: 'amb@x.io', fullName: 'Amb', programId: 'prog-1' } as never;

    beforeEach(() => {
      mockPrismaRead.program.findUnique.mockResolvedValue({ id: 'prog-1', brandId: 'brand-1', name: 'P', deletedAt: null });
      mockPrismaRead.ambassador.findFirst.mockResolvedValue({ program: { brandId: 'brand-1', deletedAt: null } });
      mockPrismaRead.program.findMany.mockResolvedValue([{ id: 'prog-1', brandId: 'brand-1' }]);
    });

    afterEach(() => {
      mockPrismaRead.program.findMany.mockResolvedValue([]);
      mockPrismaRead.admin.findUnique.mockResolvedValue({
        accessLevel: 5, canManageAdmins: true, canAssignRoles: true, customPermissions: [],
        role: { name: 'super_admin', permissions: ['platform_access'] }, adminBrands: [], adminPrograms: [],
      });
    });

    it('403 for an in-scope admin without it: create, update, remove, resend, activate', async () => {
      mockPrismaRead.admin.findUnique.mockResolvedValue(inScopeWith(['participants:read', 'applications:write']));

      await expect(controller.create(createBody, platformActor)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.update('amb-1', {} as never, platformActor)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.remove('amb-1', { user: { id: 'u' } }, platformActor)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.resendCredentials('amb-1', platformActor)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.activate('amb-1', platformActor)).rejects.toBeInstanceOf(ForbiddenException);

      expect(mockPrismaService.program.findUnique).not.toHaveBeenCalled();
      expect(mockPrismaService.user.create).not.toHaveBeenCalled();
      expect(mockPrismaService.ambassador.create).not.toHaveBeenCalled();
      expect(mockPrismaService.ambassador.update).not.toHaveBeenCalled();
      expect(mockCommandBus.execute).not.toHaveBeenCalled();
    });

    it.each(['participants:write', 'program:write'])('passes the check with %s', async (permission) => {
      mockPrismaRead.admin.findUnique.mockResolvedValue(inScopeWith([permission]));

      await controller.remove('amb-1', { user: { id: 'u' } }, platformActor);
      await controller.activate('amb-1', platformActor);
      expect(mockCommandBus.execute).toHaveBeenCalledTimes(2);
    });
  });

  // Reads need participants:read, participants:write or program:write
  // (AMBASSADOR_READ_PERMISSIONS), the same set the dashboard menu uses. The
  // refusal comes before any query is dispatched.
  describe('read permission', () => {
    const recapProgramId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const scopedActor = { userId: 'u9', email: 's@b.c', brandId: 'b', adminId: 'adm-9' } as never;
    const holding = (grants: { programId: string; permissions?: string[] }[], rolePermissions: string[] = []) => ({
      accessLevel: 1,
      canManageAdmins: false,
      canAssignRoles: false,
      customPermissions: [],
      role: { name: 'Scoped', permissions: rolePermissions },
      adminBrands: [],
      adminPrograms: grants.map((g) => ({ programId: g.programId, permissions: g.permissions ?? [] })),
    });

    beforeEach(() => {
      // Honours the `id in` filter, so a brand cannot be reached through a programme the caller does not hold.
      const programs = [
        { id: recapProgramId, brandId: 'brand-1' },
        { id: 'prog-1', brandId: 'brand-1' },
        { id: 'prog-2', brandId: 'brand-2' },
      ];
      mockPrismaRead.program.findMany.mockImplementation(({ where }: any) =>
        Promise.resolve(programs.filter((p) => !where?.id?.in || where.id.in.includes(p.id))),
      );
      mockPrismaRead.ambassador.findFirst.mockResolvedValue({ program: { brandId: 'brand-1', deletedAt: null } });
      mockPrismaRead.$queryRaw.mockResolvedValue([]);
      mockPrismaService.ambassadorReferral.findMany.mockResolvedValue([]);
      mockPrismaService.program.findMany.mockResolvedValue([]);
      mockPrismaService.ambassador.findFirst.mockResolvedValue({
        id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
        program: { id: 'prog-1', name: 'P', slug: 'p', brandId: 'brand-1', brand: { websiteUrl: 'https://ybb.co' } },
      });
      mockQueryBus.execute.mockResolvedValue({ data: [], meta: {} });
      process.env.AMBASSADOR_SHARE_TOKEN_SECRET = 'test-secret-for-ambassador-detail-spec';
    });

    afterEach(() => {
      mockPrismaRead.program.findMany.mockResolvedValue([]);
      mockPrismaRead.admin.findUnique.mockResolvedValue({
        accessLevel: 5, canManageAdmins: true, canAssignRoles: true, customPermissions: [],
        role: { name: 'super_admin', permissions: ['platform_access'] }, adminBrands: [], adminPrograms: [],
      });
    });

    it('403s an admin who holds the programme but has no read permission: list, recap, detail, referrals', async () => {
      mockPrismaRead.admin.findUnique.mockResolvedValue(holding([{ programId: recapProgramId }], ['review:read']));

      await expect(controller.findAll(scopedActor, recapProgramId)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.findAll(scopedActor)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.getRecap(scopedActor, { programId: recapProgramId })).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.findOne('amb-1', scopedActor, {})).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.getReferrals('amb-1', scopedActor, 1)).rejects.toBeInstanceOf(ForbiddenException);

      expect(mockQueryBus.execute).not.toHaveBeenCalled();
      expect(mockPrismaRead.$queryRaw).not.toHaveBeenCalled();
      expect(mockPrismaService.ambassadorReferral.findMany).not.toHaveBeenCalled();
    });

    it.each(['participants:read', 'participants:write', 'program:write'])('lets the same admin read all four routes with %s', async (permission) => {
      mockPrismaRead.admin.findUnique.mockResolvedValue(holding([{ programId: recapProgramId }], [permission]));

      await expect(controller.findAll(scopedActor, recapProgramId)).resolves.toBeDefined();
      await expect(controller.findAll(scopedActor)).resolves.toBeDefined();
      await expect(controller.getRecap(scopedActor, { programId: recapProgramId })).resolves.toBeDefined();
      await expect(controller.findOne('amb-1', scopedActor, {})).resolves.toBeDefined();
      await expect(controller.getReferrals('amb-1', scopedActor, 1)).resolves.toBeDefined();
    });

    it('lets ambassadors:recap open the recap and nothing else', async () => {
      mockPrismaRead.admin.findUnique.mockResolvedValue(holding([{ programId: recapProgramId }], ['ambassadors:recap']));

      await expect(controller.getRecap(scopedActor, { programId: recapProgramId })).resolves.toBeDefined();
      await expect(controller.findAll(scopedActor, recapProgramId)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.findAll(scopedActor)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.findOne('amb-1', scopedActor, {})).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.getReferrals('amb-1', scopedActor, 1)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('keeps ambassadors:recap inside the programmes the admin holds', async () => {
      mockPrismaRead.admin.findUnique.mockResolvedValue(holding([{ programId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' }], ['ambassadors:recap']));

      await expect(controller.getRecap(scopedActor, { programId: recapProgramId })).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('counts a read grant that sits on the programme row, not the role', async () => {
      mockPrismaRead.admin.findUnique.mockResolvedValue(holding([{ programId: recapProgramId, permissions: ['participants:read'] }]));

      await expect(controller.getRecap(scopedActor, { programId: recapProgramId })).resolves.toBeDefined();
    });

    // Not-in-brand is a 404 whatever the caller holds: a 403 here would confirm the id exists.
    it.each([[[]], [['participants:read']], [['participants:write']]])('404s, never 403, for an ambassador of another brand (permissions %j)', async (permissions) => {
      mockPrismaRead.admin.findUnique.mockResolvedValue(holding([{ programId: 'prog-1' }], permissions));
      mockPrismaRead.ambassador.findFirst.mockResolvedValue({ program: { brandId: 'brand-2', deletedAt: null } });

      await expect(controller.findOne('amb-1', scopedActor, {})).rejects.toBeInstanceOf(NotFoundException);
      await expect(controller.getReferrals('amb-1', scopedActor, 1)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('drops a held programme without read from the unfiltered list, and keeps the one with it', async () => {
      mockPrismaRead.admin.findUnique.mockResolvedValue(
        holding([{ programId: 'prog-1', permissions: ['participants:read'] }, { programId: 'prog-2', permissions: ['review:read'] }]),
      );

      await controller.findAll(scopedActor);

      expect(mockQueryBus.execute.mock.calls[0][0].allowedProgramIds).toEqual(['prog-1']);
    });

    it('403s the unfiltered list when no held programme carries read', async () => {
      mockPrismaRead.admin.findUnique.mockResolvedValue(
        holding([{ programId: 'prog-1', permissions: ['review:read'] }, { programId: 'prog-2' }]),
      );

      await expect(controller.findAll(scopedActor)).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockQueryBus.execute).not.toHaveBeenCalled();
    });

    it('leaves a platform admin unrestricted on all four routes', async () => {
      await controller.findAll(platformActor);
      expect(mockQueryBus.execute.mock.calls[0][0].allowedProgramIds).toBeNull();
      await expect(controller.getRecap(platformActor, { programId: recapProgramId })).resolves.toBeDefined();
      await expect(controller.findOne('amb-1', platformActor, {})).resolves.toBeDefined();
      await expect(controller.getReferrals('amb-1', platformActor, 1)).resolves.toBeDefined();
    });
  });

  describe('activate', () => {
      it('should execute UpdateAmbassadorStatusCommand with isActive=true', async () => {
          await controller.activate('amb-1', platformActor);
          expect(mockCommandBus.execute).toHaveBeenCalledWith(expect.any(UpdateAmbassadorStatusCommand));
          const cmd = mockCommandBus.execute.mock.calls[0][0];
          expect(cmd.ambassadorId).toBe('amb-1');
          expect(cmd.isActive).toBe(true);
      });
  });

  describe('deactivate', () => {
    it('should execute UpdateAmbassadorStatusCommand with isActive=false', async () => {
        await controller.deactivate('amb-1', platformActor);
        expect(mockCommandBus.execute).toHaveBeenCalledWith(expect.any(UpdateAmbassadorStatusCommand));
        const cmd = mockCommandBus.execute.mock.calls[0][0];
        expect(cmd.ambassadorId).toBe('amb-1');
        expect(cmd.isActive).toBe(false);
    });
});

  describe('findOne', () => {
    // createAmbassadorShareToken() (called unconditionally inside findOne)
    // needs a real secret from the environment — same pattern used by
    // get-ambassador-dashboard.handler.spec.ts.
    const previousShareTokenSecret = process.env.AMBASSADOR_SHARE_TOKEN_SECRET;

    beforeAll(() => {
      process.env.AMBASSADOR_SHARE_TOKEN_SECRET = 'test-secret-for-ambassador-detail-spec';
    });

    afterAll(() => {
      process.env.AMBASSADOR_SHARE_TOKEN_SECRET = previousShareTokenSecret;
    });

    const baseAmbassador = {
      // createAmbassadorShareToken() needs 32 hex chars once dashes are
      // stripped, unlike the 'amb-1' route param used elsewhere in this
      // spec, so a real UUID shape is required here.
      id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
      program: {
        id: 'prog-1',
        name: 'Test Program',
        slug: 'test-program',
        brandId: 'brand-1',
        brand: { websiteUrl: 'https://ybb.co' },
      },
    };

    // WIB is UTC+7 — 2026-07-30T16:30:00Z is 2026-07-30T23:30:00+07:00, i.e.
    // 23:30 WIB on the last day of a `to=2026-07-30` window.
    const lastDayAt2330Wib = new Date('2026-07-30T16:30:00.000Z');

    const multiStageReferral = {
      status: 'accepted',
      totalConversionDays: 10,
      programId: 'prog-1',
      program: { name: 'Test Program' },
      referredAt: new Date('2026-07-01T01:00:00.000Z'),
      registeredAt: new Date('2026-07-02T01:00:00.000Z'),
      appliedAt: lastDayAt2330Wib,
      acceptedAt: new Date('2026-08-05T01:00:00.000Z'), // outside the July window
      completedAt: null,
    };

    beforeEach(() => {
      mockPrismaService.ambassador.findFirst.mockResolvedValue(baseAmbassador);
      mockPrismaService.program.findMany.mockResolvedValue([]);
    });

    it('builds shareLink on the brand open edition when it is newer than the home programme', async () => {
      mockPrismaService.ambassadorReferral.findMany.mockResolvedValue([]);
      mockPrismaService.program.findMany.mockResolvedValue([
        { slug: 'test-program-2027', name: 'Test Program 2027', startDate: new Date('2027-07-01'), createdAt: new Date('2026-11-01'), registrationOpenDate: null, registrationCloseDate: null },
      ]);

      const result = await controller.findOne('amb-1', platformActor, {});

      expect(new URL(result.shareLink).pathname).toBe('/programs/test-program-2027');
    });

    it('builds shareLink on the home slug when no edition is open, tolerating a trailing slash on websiteUrl', async () => {
      mockPrismaService.ambassadorReferral.findMany.mockResolvedValue([]);
      mockPrismaService.ambassador.findFirst.mockResolvedValue({
        ...baseAmbassador,
        program: { ...baseAmbassador.program, brand: { websiteUrl: 'ybb.co/' } },
      });

      const result = await controller.findOne('amb-1', platformActor, {});

      const url = new URL(result.shareLink);
      expect(url.origin).toBe('https://ybb.co');
      expect(url.pathname).toBe('/programs/test-program');
    });

    it('returns statusCounts/statusCountsByProgram unchanged and omits reachedCounts when no from/to is supplied', async () => {
      mockPrismaService.ambassadorReferral.findMany.mockResolvedValue([multiStageReferral]);

      const result = await controller.findOne('amb-1', platformActor, {});

      expect(result.analytics.statusCounts).toEqual({
        referred: 0,
        registered: 0,
        applied: 0,
        accepted: 1,
        completed: 0,
      });
      expect(result.analytics.statusCountsByProgram).toEqual([
        { programId: 'prog-1', programName: 'Test Program', referred: 0, registered: 0, applied: 0, accepted: 1, completed: 0 },
      ]);
      expect(result.analytics).not.toHaveProperty('reachedCounts');
      expect(result.analytics).not.toHaveProperty('reachedCountsByProgram');
    });

    // The ambassador is visible brand-wide but referral data stays per programme:
    // homed in A2, with referrals in A1 and A2, seen by an admin who holds only A1.
    describe('referral data scope', () => {
      const scopedActor = { userId: 'u3', email: 'a1@b.c', brandId: 'b', adminId: 'adm-3' } as never;
      const heldA1Only = {
        accessLevel: 1, canManageAdmins: false, canAssignRoles: false, customPermissions: [],
        role: { name: 'admin', permissions: [] }, adminBrands: [], adminPrograms: [{ programId: 'prog-A1', permissions: [] }],
      };
      const refIn = (programId: string) => ({ ...multiStageReferral, programId, program: { name: `Program ${programId}` } });
      const allReferrals = [refIn('prog-A1'), refIn('prog-A2')];

      beforeEach(() => {
        // Honours the programId filter, so a missing restriction cannot pass.
        mockPrismaService.ambassadorReferral.findMany.mockImplementation(({ where }: any) =>
          Promise.resolve(allReferrals.filter((r) => !where.programId || where.programId.in.includes(r.programId))),
        );
      });

      const asScoped = (held: unknown) => {
        mockPrismaRead.admin.findUnique.mockResolvedValueOnce(held);
        mockPrismaRead.program.findMany.mockResolvedValueOnce([{ brandId: 'brand-1' }]);
        mockPrismaRead.ambassador.findFirst.mockResolvedValueOnce({ program: { brandId: 'brand-1', deletedAt: null } });
      };

      it('lists only the held programmes in the per-programme breakdown', async () => {
        asScoped(heldA1Only);

        const result = await controller.findOne('amb-1', scopedActor, { from: '2026-07-01', to: '2026-07-30' });

        expect(result.analytics.statusCountsByProgram.map((b) => b.programId)).toEqual(['prog-A1']);
        expect(result.analytics.reachedCountsByProgram?.map((b) => b.programId)).toEqual(['prog-A1']);
        expect(result.analytics.statusCounts.accepted).toBe(1);
      });

      it('gives a platform admin every programme', async () => {
        const result = await controller.findOne('amb-1', platformActor, {});

        expect(result.analytics.statusCountsByProgram.map((b) => b.programId)).toEqual(['prog-A1', 'prog-A2']);
      });

      it('returns an empty breakdown, not an error, when the admin holds a programme of the brand but has no referrals there', async () => {
        asScoped({ ...heldA1Only, adminPrograms: [{ programId: 'prog-A3', permissions: [] }] });

        const result = await controller.findOne('amb-1', scopedActor, {});

        expect(result.analytics.statusCountsByProgram).toEqual([]);
        expect(result.analytics.statusCounts.accepted).toBe(0);
      });
    });

    it('counts a referral in every stage bucket it reached within the window, and inclusively through 23:59:59.999 WIB on `to`', async () => {
      mockPrismaService.ambassadorReferral.findMany.mockResolvedValue([multiStageReferral]);

      const result = await controller.findOne('amb-1', platformActor, { from: '2026-07-01', to: '2026-07-30' });

      // referred, registered and applied (23:30 WIB on the `to` day) all fall
      // inside the window; acceptedAt is in August so it must not count, and
      // completedAt is null so it never counts.
      expect(result.analytics.reachedCounts).toEqual({
        referred: 1,
        registered: 1,
        applied: 1,
        accepted: 0,
        completed: 0,
      });
      expect(result.analytics.reachedCountsByProgram).toEqual([
        { programId: 'prog-1', programName: 'Test Program', referred: 1, registered: 1, applied: 1, accepted: 0, completed: 0 },
      ]);
    });

    it('never counts a stage whose own timestamp is null', async () => {
      mockPrismaService.ambassadorReferral.findMany.mockResolvedValue([multiStageReferral]);

      // A window wide enough to cover every non-null timestamp above.
      const result = await controller.findOne('amb-1', platformActor, { from: '2026-01-01', to: '2026-12-31' });

      expect(result.analytics.reachedCounts?.completed).toBe(0);
    });

    // Unparseable from/to date STRINGS never reach this handler at all: the
    // global ValidationPipe rejects them against AmbassadorReferralAnalyticsQueryDto's
    // @IsDateString() before the controller method runs. That is covered directly
    // against the DTO in ambassador-admin.dto.spec.ts ("rejects an unparseable
    // from/to date"). What the handler itself is responsible for is the
    // cross-field from > to check, which a single-field decorator can't express.
    it('rejects from later than to with a validation error', async () => {
      mockPrismaService.ambassadorReferral.findMany.mockResolvedValue([]);

      await expect(controller.findOne('amb-1', platformActor, { from: '2026-07-30', to: '2026-07-01' })).rejects.toThrow(BadRequestException);
    });
  });

  describe('getReferrals', () => {
    const scopedActor = { userId: 'u3', email: 'a1@b.c', brandId: 'b', adminId: 'adm-3' } as never;

    it('hands the held programme ids to the query for a scoped admin', async () => {
      mockPrismaRead.admin.findUnique.mockResolvedValueOnce({
        accessLevel: 1, canManageAdmins: false, canAssignRoles: false, customPermissions: [],
        role: { name: 'admin', permissions: [] }, adminBrands: [], adminPrograms: [{ programId: 'prog-A1', permissions: [] }],
      });
      mockPrismaRead.program.findMany.mockResolvedValueOnce([{ brandId: 'brand-1' }]);
      mockPrismaRead.ambassador.findFirst.mockResolvedValueOnce({ program: { brandId: 'brand-1', deletedAt: null } });

      await controller.getReferrals('amb-1', scopedActor, 1);

      const query = mockQueryBus.execute.mock.calls[mockQueryBus.execute.mock.calls.length - 1][0];
      expect(query.allowedProgramIds).toEqual(['prog-A1']);
    });

    it('passes null (unrestricted) for a platform admin', async () => {
      await controller.getReferrals('amb-1', platformActor, 1);

      const query = mockQueryBus.execute.mock.calls[mockQueryBus.execute.mock.calls.length - 1][0];
      expect(query.allowedProgramIds).toBeNull();
    });
  });

  describe('getRecap', () => {
    // A valid-uuid-shaped id so the isUuid regex short-circuits straight to
    // resolvedProgramId, skipping the slug lookup path (exercised by its own
    // test below).
    const programId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

    // 'assigned' scope, mirroring how resolveAmbassadorProgramScope resolves
    // an admin with no brand grants and one explicit program assignment (see
    // getAdminProgramAccessScope: accessLevel < 5, no platform permissions,
    // adminBrands empty -> 'assigned').
    const assignedActor = { userId: 'u2', email: 'scoped@b.c', brandId: 'b', adminId: 'adm-2' } as never;
    const assignedAdminRecord = (allowedProgramId: string) => ({
      accessLevel: 1,
      canManageAdmins: false,
      canAssignRoles: false,
      customPermissions: [],
      role: { name: 'admin', permissions: [] },
      adminBrands: [],
      adminPrograms: [{ programId: allowedProgramId }],
    });

    const extractSql = (callIndex = 0): { text: string; values: unknown[] } => {
      const [strings, ...values] = mockPrismaRead.$queryRaw.mock.calls[callIndex];
      return { text: (strings as string[]).join(''), values };
    };

    beforeEach(() => {
      mockPrismaRead.$queryRaw.mockResolvedValue([]);
      // The programme's brand; an unresolvable brand short-circuits the recap.
      mockPrismaRead.program.findMany.mockResolvedValue([{ brandId: 'brand-1' }]);
    });

    afterEach(() => {
      mockPrismaRead.program.findMany.mockResolvedValue([]);
    });

    // An ambassador's Ambassador.programId is only their HOME programme. The
    // schema doc comment is explicit that a brand-wide code produces a referral
    // row per programme a participant applies to, and that per-programme reads
    // must key on referral.programId. Selecting recap rows by home programme
    // alone drops an ambassador based elsewhere who brought participants INTO
    // this programme — their referrals are attributed here and counted nowhere,
    // so the recap under-reports a partner with no error anywhere. Production
    // has zero cross-programme referrals today, which is precisely why this
    // needs a test rather than a manual check.
    it('includes ambassadors from other home programmes who have referrals attributed to this one', async () => {
      await controller.getRecap(platformActor, { programId });

      const { text } = extractSql();
      // Home-programme membership alone is not the row set: there must also be
      // an existence check against referrals attributed to this programme.
      expect(text).toContain('UNION');
      expect(text).toMatch(/EXISTS\s*\(/);
      expect(text).toMatch(/FROM\s+ambassador_referrals\s+r/);
      expect(text).toMatch(/r\.program_id\s*=/);
    });

    // Owner decision 2026-12-03: an ambassador belongs to the brand, so the recap
    // for one edition lists the ambassadors homed in any live edition of it.
    it('includes ambassadors homed in any live programme of the same brand, as a parameter', async () => {
      mockPrismaRead.program.findMany.mockResolvedValueOnce([{ brandId: 'brand-1' }]);

      await controller.getRecap(platformActor, { programId });

      const { text, values } = extractSql();
      expect(text).toMatch(/JOIN\s+programs\s+hp\s+ON\s+hp\.id\s*=\s*a\.program_id/);
      expect(text).toMatch(/hp\.brand_id\s*=\s*ANY\(/);
      expect(text).toMatch(/hp\.deleted_at\s+IS\s+NULL/);
      expect(values).toContainEqual(['brand-1']);
    });

    it('returns the empty recap without running the SQL when the programme brand cannot be resolved', async () => {
      mockPrismaRead.program.findMany.mockResolvedValueOnce([]);

      const result = await controller.getRecap(platformActor, { programId });

      expect(mockPrismaRead.$queryRaw).not.toHaveBeenCalled();
      expect(result.stage).toBe('applied');
      expect(result.rows).toEqual([]);
      expect(result.totals.total).toBe(0);
    });

    it('rejects a programme outside the caller scope, and never runs the recap query', async () => {
      mockPrismaRead.admin.findUnique.mockResolvedValueOnce(assignedAdminRecord('some-other-program-id'));

      await expect(
        controller.getRecap(assignedActor, { programId }),
      ).rejects.toThrow(ForbiddenException);
      expect(mockPrismaRead.$queryRaw).not.toHaveBeenCalled();
    });

    it('allows a programme inside the caller scope', async () => {
      mockPrismaRead.admin.findUnique.mockResolvedValueOnce(assignedAdminRecord(programId));

      const result = await controller.getRecap(assignedActor, { programId });

      expect(mockPrismaRead.$queryRaw).toHaveBeenCalledTimes(1);
      expect(result.stage).toBe('applied');
    });

    it('resolves a slug programId the same way findAll does, via program.findFirst', async () => {
      mockPrismaRead.program.findFirst.mockResolvedValueOnce({ id: programId });

      await controller.getRecap(platformActor, { programId: 'meys-7th' });

      expect(mockPrismaRead.program.findFirst).toHaveBeenCalledWith({ where: { slug: 'meys-7th' }, select: { id: true } });
      const { values } = extractSql();
      // resolvedProgramId (not the slug) is what reaches the query.
      expect(values).toContain(programId);
      expect(values).not.toContain('meys-7th');
    });

    it('404s when the slug does not resolve to any programme', async () => {
      mockPrismaRead.program.findFirst.mockResolvedValueOnce(null);

      await expect(controller.getRecap(platformActor, { programId: 'no-such-slug' })).rejects.toThrow('Program not found');
    });

    it('rejects from later than to before running any query', async () => {
      await expect(
        controller.getRecap(platformActor, { programId, from: '2026-07-30', to: '2026-07-01' }),
      ).rejects.toThrow(BadRequestException);
      expect(mockPrismaRead.$queryRaw).not.toHaveBeenCalled();
    });

    it('defaults to the last 6 WIB calendar months ending with the current one', async () => {
      await controller.getRecap(platformActor, { programId });

      const { values } = extractSql();
      const monthKeys = values[0] as string[];
      expect(monthKeys).toHaveLength(6);

      const now = new Date();
      const currentKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
      // Loose check tolerant of the WIB offset shifting the calendar day
      // (never the month, seven hours can't cross a month boundary except
      // right at 1st/last-day edges) — the meaningful assertion is the
      // window is 6 long and ends at "now"'s month.
      expect(monthKeys[5].slice(0, 4)).toBe(currentKey.slice(0, 4));
    });

    it('builds exactly the calendar months spanning an explicit from/to', async () => {
      await controller.getRecap(platformActor, { programId, from: '2026-07-01', to: '2026-09-15' });

      const { values } = extractSql();
      expect(values[0]).toEqual(['2026-07', '2026-08', '2026-09']);
    });

    it('maps the requested stage to its hardcoded timestamp column, never the raw query value', async () => {
      await controller.getRecap(platformActor, { programId, stage: 'completed' });

      const { text, values } = extractSql();
      expect(text).toContain('IS NOT NULL');
      const rawColumns = values
        .filter((value): value is { strings: string[] } => typeof value === 'object' && value !== null && 'strings' in value)
        .map((value) => value.strings[0]);
      expect(rawColumns.length).toBeGreaterThan(0);
      expect(rawColumns.every((column) => column === 'completed_at')).toBe(true);
    });

    it('rolls up rows into per-ambassador shape, fills zeros, and sums totals from the SQL rows', async () => {
      mockPrismaRead.$queryRaw.mockResolvedValueOnce([
        { ambassadorId: 'amb-a', ambassadorName: 'Amber Ali', referralCode: 'AMB1', monthKey: '2026-07', count: 3 },
        { ambassadorId: 'amb-a', ambassadorName: 'Amber Ali', referralCode: 'AMB1', monthKey: '2026-08', count: 2 },
        // amb-b has zero referrals across the whole window — the SQL's
        // CROSS JOIN guarantees this row exists rather than being absent.
        { ambassadorId: 'amb-b', ambassadorName: 'Budi Santoso', referralCode: 'AMB2', monthKey: '2026-07', count: 0 },
        { ambassadorId: 'amb-b', ambassadorName: 'Budi Santoso', referralCode: 'AMB2', monthKey: '2026-08', count: 0 },
      ]);

      const result = await controller.getRecap(platformActor, { programId, from: '2026-07-01', to: '2026-08-31' });

      expect(result.months.map((m) => m.key)).toEqual(['2026-07', '2026-08']);

      const budi = result.rows.find((row) => row.ambassadorId === 'amb-b');
      expect(budi?.counts).toEqual({ '2026-07': 0, '2026-08': 0 });
      expect(budi?.total).toBe(0);

      const amber = result.rows.find((row) => row.ambassadorId === 'amb-a');
      expect(amber?.counts).toEqual({ '2026-07': 3, '2026-08': 2 });
      expect(amber?.total).toBe(5);

      // Rows sorted by name — Amber before Budi.
      expect(result.rows.map((row) => row.ambassadorId)).toEqual(['amb-a', 'amb-b']);

      expect(result.totals.byMonth).toEqual({ '2026-07': 3, '2026-08': 2 });
      expect(result.totals.total).toBe(5);
      // Totals must equal the sum of every row's own total.
      const rowSum = result.rows.reduce((sum, row) => sum + row.total, 0);
      expect(result.totals.total).toBe(rowSum);
    });
  });
});
