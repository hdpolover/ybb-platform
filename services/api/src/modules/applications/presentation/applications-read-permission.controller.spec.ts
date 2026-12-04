// services/api/src/modules/applications/presentation/applications-read-permission.controller.spec.ts
//
// The applicant list, export, detail, edit history, review read, fee-mismatch
// and agreement-letter queues checked only that the admin was in the programme's
// scope, so a News Writer or an ambassadors:recap-only admin assigned to a
// programme could read applicant names and emails. They now also need a read
// permission, the union of the dashboard's submissions/scoring/participants
// menu rules. Platform tier still passes everything.
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe, ExecutionContext } from '@nestjs/common';
import * as request from 'supertest';
import { ApplicationsController } from './applications.controller';
import { JwtAuthGuard } from '@modules/auth/infrastructure/guards/jwt-auth.guard';
import { RolesGuard } from '@modules/auth/infrastructure/guards/roles.guard';
import { UserRole } from '@core/entities/user.entity';
import { CacheService } from '@shared/infrastructure/cache/cache.service';
import { PrismaReadService } from '@shared/infrastructure/prisma/prisma-read.service';
import { HttpExceptionFilter } from '@shared/filters/http-exception.filter';
import { CreateApplicationHandler } from '../application/commands/handlers/create-application.handler';
import { UpdateApplicationHandler } from '../application/commands/handlers/update-application.handler';
import { SubmitApplicationHandler } from '../application/commands/handlers/submit-application.handler';
import { ReviewApplicationHandler } from '../application/commands/handlers/review-application.handler';
import { WithdrawApplicationHandler } from '../application/commands/handlers/withdraw-application.handler';
import { SwitchApplicationCategoryHandler } from '../application/commands/handlers/switch-application-category.handler';
import { CreateRegistrationPaymentIntentHandler } from '../application/commands/handlers/create-registration-payment-intent.handler';
import { AdminUpdateSubmissionHandler } from '../application/commands/handlers/admin-update-submission.handler';
import { GetApplicationHandler } from '../application/queries/handlers/get-application.handler';
import { ListApplicationsHandler } from '../application/queries/handlers/list-applications.handler';
import { ExportApplicationsHandler } from '../application/queries/handlers/export-applications.handler';
import { GetApplicationEditHistoryHandler } from '../application/queries/handlers/get-application-edit-history.handler';
import { GetApplicationReviewHandler } from '../application/queries/handlers/get-application-review.handler';
import { UpsertApplicationReviewHandler } from '../application/commands/handlers/upsert-application-review.handler';
import { RegistrationFeeMismatchesHandler } from '../application/queries/handlers/registration-fee-mismatches.handler';
import { ReviewDocumentHandler } from '../application/commands/handlers/review-document.handler';
import { GetDocumentReviewQueueHandler } from '../application/queries/handlers/get-document-review-queue.handler';

const PROGRAM = 'prog-mine';

// Prod admin_roles (read 2026-12-04).
const ROLES = {
  newsWriter: ['program:read', 'content:read', 'content:write', 'announcements:read', 'announcements:write', 'media:read', 'media:write', 'documents:read'],
  reviewer: ['program:read', 'applications:read', 'applications:write', 'review:read', 'review:write', 'documents:read'],
  digitalMarketing: ['participants:read', 'participants:write', 'support:write', 'support:read', 'payments:read', 'announcements:read', 'media:write'],
  programAdmin: ['program:read', 'program:write', 'applications:read', 'applications:write', 'participants:read', 'participants:write', 'payments:read', 'documents:read', 'announcements:read', 'media:read'],
  finance: ['program:read', 'participants:read', 'payments:read', 'payments:write'],
  customerService: ['program:read', 'applications:read', 'participants:read', 'support:read', 'support:write', 'payments:read', 'support:impersonate'],
  editor: ['program:read', 'content:read', 'content:write', 'documents:read', 'documents:write', 'media:read', 'media:write', 'announcements:read', 'announcements:write'],
  affiliateRecap: ['ambassadors:recap'],
};

const holding = (rolePermissions: string[], accessLevel = 1) => ({
  accessLevel,
  canManageAdmins: false,
  canAssignRoles: false,
  customPermissions: [],
  role: { name: 'Scoped', permissions: rolePermissions },
  adminBrands: [],
  adminPrograms: accessLevel >= 5 ? [] : [{ programId: PROGRAM, permissions: [] }],
});

type Route = {
  name: string;
  // Permissions that open the route (the API's APPLICATION_READ_PERMISSIONS etc.).
  anyOf: string[];
  send: (server: ReturnType<INestApplication['getHttpServer']>) => request.Test;
};

const APPLICATION_READ = ['applications:read', 'applications:write', 'review:read', 'review:write', 'participants:read', 'participants:write', 'program:write'];

// Scoring menu rules: the review read is narrower than the applicant list.
const REVIEW_READ = ['review:read', 'review:write', 'applications:read', 'applications:write'];

const routes: Route[] = [
  { name: 'GET /applications', anyOf: APPLICATION_READ, send: (s) => request(s).get('/applications').query({ programId: PROGRAM }) },
  { name: 'GET /applications/export', anyOf: APPLICATION_READ, send: (s) => request(s).get('/applications/export').query({ brandId: 'brand-1', programId: PROGRAM }) },
  { name: 'GET /applications/:id', anyOf: APPLICATION_READ, send: (s) => request(s).get('/applications/app-1') },
  { name: 'GET /applications/:id/edit-history', anyOf: APPLICATION_READ, send: (s) => request(s).get('/applications/app-1/edit-history') },
  { name: 'GET /applications/:id/review', anyOf: REVIEW_READ, send: (s) => request(s).get('/applications/app-1/review').query({ stage: 'application' }) },
  { name: 'GET /applications/registration-fee-mismatches', anyOf: ['payments:read', 'payments:write'], send: (s) => request(s).get('/applications/registration-fee-mismatches').query({ programId: PROGRAM }) },
  { name: 'GET /applications/documents/review-queue', anyOf: ['applications:read', 'applications:write', 'program:write'], send: (s) => request(s).get('/applications/documents/review-queue').query({ programId: PROGRAM }) },
];

async function bootstrap(admin: object) {
  const readPrisma = {
    admin: { findUnique: jest.fn().mockResolvedValue(admin) },
    program: { findUnique: jest.fn().mockResolvedValue({ id: PROGRAM, brandId: 'brand-1', name: 'Mine', deletedAt: null }) },
    participantApplication: { findUnique: jest.fn().mockResolvedValue({ programId: PROGRAM }) },
  };
  const reached = jest.fn().mockResolvedValue({ applications: [], data: [], total: 0 });
  const handler = { execute: reached };
  const noop = { execute: jest.fn() };

  const module: TestingModule = await Test.createTestingModule({
    controllers: [ApplicationsController],
    providers: [
      { provide: CreateApplicationHandler, useValue: noop },
      { provide: UpdateApplicationHandler, useValue: noop },
      { provide: SubmitApplicationHandler, useValue: noop },
      { provide: ReviewApplicationHandler, useValue: noop },
      { provide: WithdrawApplicationHandler, useValue: noop },
      { provide: SwitchApplicationCategoryHandler, useValue: noop },
      { provide: CreateRegistrationPaymentIntentHandler, useValue: noop },
      { provide: AdminUpdateSubmissionHandler, useValue: noop },
      { provide: GetApplicationHandler, useValue: handler },
      { provide: ListApplicationsHandler, useValue: handler },
      { provide: ExportApplicationsHandler, useValue: handler },
      { provide: GetApplicationEditHistoryHandler, useValue: handler },
      { provide: GetApplicationReviewHandler, useValue: handler },
      { provide: UpsertApplicationReviewHandler, useValue: noop },
      { provide: RegistrationFeeMismatchesHandler, useValue: handler },
      { provide: ReviewDocumentHandler, useValue: noop },
      { provide: GetDocumentReviewQueueHandler, useValue: handler },
      { provide: CacheService, useValue: { get: jest.fn(), set: jest.fn() } },
      { provide: PrismaReadService, useValue: readPrisma },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({
      canActivate: (context: ExecutionContext) => {
        context.switchToHttp().getRequest().user = { userId: 'u-1', adminId: 'admin-1', role: [UserRole.ADMIN] };
        return true;
      },
    })
    .overrideGuard(RolesGuard)
    .useValue({ canActivate: () => true })
    .compile();

  const app = module.createNestApplication();
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.init();
  return { app, reached };
}

describe('admin application read routes require a read permission on the programme', () => {
  let app: INestApplication;
  afterEach(async () => {
    if (app) await app.close();
  });

  async function call(route: Route, permissions: string[], accessLevel = 1) {
    const built = await bootstrap(holding(permissions, accessLevel));
    app = built.app;
    const res = await route.send(app.getHttpServer());
    return { res, reached: built.reached };
  }

  describe.each(routes)('$name', (route) => {
    it.each([['newsWriter'], ['affiliateRecap']] as const)('403 for %s, handler never runs', async (role) => {
      // News Writer has no applications/participants/payments permission at all.
      const { res, reached } = await call(route, ROLES[role]);
      expect(res.status).toBe(403);
      expect(reached).not.toHaveBeenCalled();
    });

    it.each(route.anyOf)('200 for an in-scope admin holding only %s', async (permission) => {
      const { res, reached } = await call(route, [permission]);
      expect(res.status).toBe(200);
      expect(reached).toHaveBeenCalled();
    });

    it('200 for a platform-tier admin holding no permission', async () => {
      const { res, reached } = await call(route, [], 5);
      expect(res.status).toBe(200);
      expect(reached).toHaveBeenCalled();
    });
  });

  // Every role that uses the submissions/participants pages today keeps the applicant list.
  it.each([['reviewer'], ['digitalMarketing'], ['programAdmin'], ['finance'], ['customerService']] as const)(
    '%s can still list applicants',
    async (role) => {
      const { res } = await call(routes[0], ROLES[role]);
      expect(res.status).toBe(200);
    },
  );

  it('the editor role (documents/content only) cannot list applicants', async () => {
    const { res } = await call(routes[0], ROLES.editor);
    expect(res.status).toBe(403);
  });
});

// Reviewer scores and notes: only the scoring menu's roles read them.
describe('GET /applications/:id/review is limited to the scoring roles', () => {
  const reviewRoute = routes.find((r) => r.name === 'GET /applications/:id/review') as Route;
  let app: INestApplication;
  afterEach(async () => {
    if (app) await app.close();
  });

  async function status(permissions: string[]) {
    const built = await bootstrap(holding(permissions));
    app = built.app;
    return (await reviewRoute.send(app.getHttpServer())).status;
  }

  it.each([['finance'], ['digitalMarketing']] as const)('403 for %s', async (role) => {
    expect(await status(ROLES[role])).toBe(403);
  });

  // Customer Service holds applications:read, which the scoring menu rule (and
  // Program Admin's only way into scoring) needs, so it keeps the read. An any-of
  // set cannot tell it apart from Program Admin.
  it.each([['reviewer'], ['programAdmin'], ['customerService']] as const)('%s keeps scoring', async (role) => {
    expect(await status(ROLES[role])).toBe(200);
  });

  it('participants:* and program:write alone no longer open it', async () => {
    expect(await status(['participants:read', 'participants:write', 'program:write'])).toBe(403);
  });
});
