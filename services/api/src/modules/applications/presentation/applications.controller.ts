import { isUUID } from 'class-validator';
import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Param,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  Logger,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ParseEnumPipe,
  Req,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { JwtAuthGuard } from '@modules/auth/infrastructure/guards/jwt-auth.guard';
import { RolesGuard } from '@modules/auth/infrastructure/guards/roles.guard';
import { Roles } from '@modules/auth/application/decorators/roles.decorator';
import { UserRole } from '@core/entities/user.entity';
import { CacheService } from '@shared/infrastructure/cache/cache.service';
import { CACHE_KEYS, CACHE_TTL } from '@shared/constants/cache-keys';
import { PrismaReadService } from '@shared/infrastructure/prisma/prisma-read.service';
import { CacheInvalidate } from '@shared/decorators/cache-invalidate.decorator';
import {
  assertBrandAccess,
  assertProgramAccess,
  getRequestAdminScope,
  orNotFound,
} from '@shared/guards/admin-scope.guard';
import { assertProgramPermission, programIdsWithPermission } from '@shared/guards/admin-permission.guard';
import { AuditTrail } from '@shared/decorators/audit-trail.decorator';
import { ChangeType, PaymentStatus, ScoringStage } from '@prisma/client';

// Commands
import { CreateApplicationHandler } from '../application/commands/handlers/create-application.handler';
import { UpdateApplicationHandler } from '../application/commands/handlers/update-application.handler';
import { SubmitApplicationHandler } from '../application/commands/handlers/submit-application.handler';
import { ReviewApplicationHandler } from '../application/commands/handlers/review-application.handler';
import { WithdrawApplicationHandler } from '../application/commands/handlers/withdraw-application.handler';
import { SwitchApplicationCategoryHandler } from '../application/commands/handlers/switch-application-category.handler';
import { CreateRegistrationPaymentIntentHandler } from '../application/commands/handlers/create-registration-payment-intent.handler';
import { GetApplicationEditHistoryHandler } from '../application/queries/handlers/get-application-edit-history.handler';
import { GetApplicationEditHistoryQuery } from '../application/queries/get-application-edit-history.query';
import { ApplicationEditHistoryEntryDto } from '../application/dto/application-edit-history-response.dto';
import { AdminUpdateSubmissionHandler } from '../application/commands/handlers/admin-update-submission.handler';
import { AdminUpdateSubmissionCommand } from '../application/commands/admin-update-submission.command';

import { CreateApplicationCommand } from '../application/commands/create-application.command';
import { UpdateApplicationCommand } from '../application/commands/update-application.command';
import { SubmitApplicationCommand } from '../application/commands/submit-application.command';
import { ReviewApplicationCommand } from '../application/commands/review-application.command';
import { WithdrawApplicationCommand } from '../application/commands/withdraw-application.command';
import { SwitchApplicationCategoryCommand } from '../application/commands/switch-application-category.command';
import { CreateRegistrationPaymentIntentCommand } from '../application/commands/create-registration-payment-intent.command';

// Queries
import { GetApplicationHandler } from '../application/queries/handlers/get-application.handler';
import { ListApplicationsHandler } from '../application/queries/handlers/list-applications.handler';
import { ExportApplicationsHandler } from '../application/queries/handlers/export-applications.handler';
import { GetApplicationReviewHandler } from '../application/queries/handlers/get-application-review.handler';
import { RegistrationFeeMismatchesHandler } from '../application/queries/handlers/registration-fee-mismatches.handler';
import { RegistrationFeeMismatchesQuery } from '../application/queries/registration-fee-mismatches.query';
import { GetApplicationQuery } from '../application/queries/get-application.query';
import { GetApplicationReviewQuery } from '../application/queries/get-application-review.query';
import {
  ListApplicationsQuery,
  ListApplicationsSortBy,
  ListApplicationsSortOrder,
} from '../application/queries/list-applications.query';
import { ExportApplicationsQuery } from '../application/queries/export-applications.query';
import { StreamableFile } from '@nestjs/common';
import { CurrentUser, CurrentUserData } from '@shared/decorators/current-user.decorator';
import { resolveActingAdminId } from '@shared/utils/resolve-acting-admin-id';

// Scoring review command
import { UpsertApplicationReviewHandler } from '../application/commands/handlers/upsert-application-review.handler';
import { UpsertApplicationReviewCommand } from '../application/commands/upsert-application-review.command';

// Document review command (agreement letter review, Phase 1)
import { ReviewDocumentHandler } from '../application/commands/handlers/review-document.handler';
import { ReviewDocumentCommand } from '../application/commands/review-document.command';

// Document review queue (agreement letter review, Phase 2)
import { GetDocumentReviewQueueHandler } from '../application/queries/handlers/get-document-review-queue.handler';
import { GetDocumentReviewQueueQuery, DocumentReviewStatus } from '../application/queries/get-document-review-queue.query';

// DTOs
import { CreateApplicationRequestDto } from './dto/create-application-request.dto';
import { UpdateApplicationRequestDto } from './dto/update-application-request.dto';
import { ReviewApplicationRequestDto } from './dto/review-application-request.dto';
import { SwitchApplicationCategoryRequestDto } from './dto/switch-application-category-request.dto';
import { AdminUpdateSubmissionDto } from './dto/admin-update-submission.dto';
import { UpsertApplicationReviewRequestDto } from './dto/upsert-application-review-request.dto';
import { ReviewDocumentRequestDto } from './dto/review-document-request.dto';
import { ApplicationResponseDto, ApplicationListResponseDto } from '../application/dto/application-response.dto';
import { RegistrationFeeMismatchListResponseDto } from '../application/dto/registration-fee-mismatch-response.dto';
import { ApplicationReviewResponseDto } from '../application/dto/application-review-response.dto';
import { ApplicationCategory, ApplicationStatus, ScoreStatus } from '@core/entities/participant-application.entity';

// Write-level twins of the dashboard's submissions/scoring menu rules
// (services/admin-dashboard/lib/admin-access.ts). Reviewers act through
// review:write; Program Admins through applications:write.
const APPLICATION_WRITE_PERMISSIONS = ['applications:write'];
const REVIEW_WRITE_PERMISSIONS = ['review:write', 'applications:write'];
// Admin submit / payment intent are also offered on the payments page.
const APPLICATION_PAYMENT_WRITE_PERMISSIONS = ['applications:write', 'payments:write'];
// Read-level twin: the union of the dashboard's submissions, scoring and
// participants menu rules. Applicant names and emails sit behind this.
const APPLICATION_READ_PERMISSIONS = [
  'applications:read',
  'applications:write',
  'review:read',
  'review:write',
  'participants:read',
  'participants:write',
  'program:write',
];
// Twin of the dashboard's scoring menu rules (scoring, scoring-fully-funded,
// scoring-interview). Reviewer scores and notes sit behind this, so it is
// narrower than APPLICATION_READ_PERMISSIONS: participants:* and program:write
// open the applicant pages but no screen of theirs shows a score. Program Admin
// reaches scoring through applications:*, so program:write is not needed here.
const REVIEW_READ_PERMISSIONS = ['review:read', 'review:write', 'applications:read', 'applications:write'];
// Revenue page menu rule: the registration-fee mismatch table.
const FEE_MISMATCH_READ_PERMISSIONS = ['payments:read', 'payments:write'];
// submissions-agreement-letters menu rule.
const DOCUMENT_QUEUE_READ_PERMISSIONS = ['applications:read', 'applications:write', 'program:write'];

/**
 * Applications Controller
 * 
 * Presentation Layer - REST API
 * Handles HTTP requests for application operations
 */
@ApiTags('Applications')
@Controller('applications')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class ApplicationsController {
  private readonly logger = new Logger(ApplicationsController.name);
  private static readonly SORT_BY_VALUES: ReadonlySet<ListApplicationsSortBy> = new Set([
    'updatedAt',
    'createdAt',
    'submittedAt',
    'participantName',
    'country',
    'status',
    'registrationPaymentStatus',
    'programPaymentStatus',
    'scoreTotal',
    'scoreStatus',
  ]);
  private static readonly FUNDING_DECISION_VALUES: ReadonlySet<string> = new Set(['awarded', 'not_awarded', 'none']);
  private static readonly SORT_ORDER_VALUES: ReadonlySet<ListApplicationsSortOrder> = new Set(['asc', 'desc']);
  private static readonly CATEGORY_VALUES: ReadonlySet<ApplicationCategory> = new Set([
    ApplicationCategory.FULLY_FUNDED,
    ApplicationCategory.SELF_FUNDED,
  ]);
  private static readonly PAYMENT_STATUS_VALUES: ReadonlySet<PaymentStatus> = new Set([
    PaymentStatus.unpaid,
    PaymentStatus.paid,
    PaymentStatus.processing,
    PaymentStatus.failed,
    PaymentStatus.refunded,
  ]);
  private static readonly SCORE_STATUS_VALUES: ReadonlySet<ScoreStatus> = new Set([
    ScoreStatus.PENDING,
    ScoreStatus.SCORED,
    ScoreStatus.GO_TO_INTERVIEW,
    ScoreStatus.REJECTED,
    ScoreStatus.FINALIST,
    ScoreStatus.NOT_SELECTED,
  ]);

  // Pagination bounds for GET /applications (shared by every admin list page
  // that calls this endpoint) — keeps `limit`/`offset` parsing NaN-safe and
  // prevents an unbounded `limit` from turning into a full-table scan.
  private static readonly DEFAULT_PAGE_SIZE = 20;
  private static readonly MIN_PAGE_SIZE = 1;
  private static readonly MAX_PAGE_SIZE = 500;
  private static readonly DEFAULT_OFFSET = 0;
  private static readonly MIN_OFFSET = 0;

  private static parseLimit(raw?: number): number {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return ApplicationsController.DEFAULT_PAGE_SIZE;
    return Math.min(
      Math.max(Math.floor(parsed), ApplicationsController.MIN_PAGE_SIZE),
      ApplicationsController.MAX_PAGE_SIZE,
    );
  }

  private static parseOffset(raw?: number): number {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return ApplicationsController.DEFAULT_OFFSET;
    return Math.max(Math.floor(parsed), ApplicationsController.MIN_OFFSET);
  }

  constructor(
    private readonly createApplicationHandler: CreateApplicationHandler,
    private readonly updateApplicationHandler: UpdateApplicationHandler,
    private readonly submitApplicationHandler: SubmitApplicationHandler,
    private readonly reviewApplicationHandler: ReviewApplicationHandler,
    private readonly withdrawApplicationHandler: WithdrawApplicationHandler,
    private readonly switchApplicationCategoryHandler: SwitchApplicationCategoryHandler,
    private readonly createRegistrationPaymentIntentHandler: CreateRegistrationPaymentIntentHandler,
    private readonly adminUpdateSubmissionHandler: AdminUpdateSubmissionHandler,
    private readonly getApplicationHandler: GetApplicationHandler,
    private readonly listApplicationsHandler: ListApplicationsHandler,
    private readonly exportApplicationsHandler: ExportApplicationsHandler,
    private readonly cacheService: CacheService,
    private readonly readPrisma: PrismaReadService,
    private readonly getApplicationReviewHandler: GetApplicationReviewHandler,
    private readonly upsertApplicationReviewHandler: UpsertApplicationReviewHandler,
    private readonly registrationFeeMismatchesHandler: RegistrationFeeMismatchesHandler,
    private readonly reviewDocumentHandler: ReviewDocumentHandler,
    private readonly getDocumentReviewQueueHandler: GetDocumentReviewQueueHandler,
    private readonly getApplicationEditHistoryHandler: GetApplicationEditHistoryHandler,
  ) { }

  /**
   * Narrows the caller-supplied brand/program filters to what the caller is
   * actually scoped to. Platform-scope admins (and super admins) are passed
   * through untouched, so their behavior is exactly as before.
   *
   * For everyone else the query's brandId is never trusted on its own: an
   * in-scope programId wins and the brandId is dropped, a brandId alone must be
   * one of the caller's own admin_brands, and an admin holding only program
   * assignments falls back to exactly those programIds. A scoped caller that
   * supplies neither is refused rather than served the whole platform.
   */
  /**
   * Refuses a caller who may not act on this application's programme.
   *
   * Reads the owning programme from the application row rather than trusting a
   * path or body value, then defers to the shared programme-scope rule so this
   * route cannot drift from the other ~10 sites using it.
   */
  private async assertCanReviewApplication(
    req: { user?: { adminId?: string } },
    applicationId: string,
    requiredPermissions?: readonly string[],
  ): Promise<void> {
    const scope = await getRequestAdminScope(this.readPrisma, req);
    if (scope.kind === 'platform') {
      return;
    }

    const notFound = () => new NotFoundException(`Application ${applicationId} not found`);

    const application = await this.readPrisma.participantApplication.findUnique({
      where: { id: applicationId },
      select: { programId: true },
    });

    if (!application?.programId) {
      throw notFound();
    }

    await orNotFound(
      () => assertProgramAccess(this.readPrisma, scope, application.programId),
      notFound,
    );

    // In scope but missing the permission: 403, after the 404 above so ids
    // still cannot be probed across brands.
    if (requiredPermissions) {
      await assertProgramPermission(
        this.readPrisma,
        req.user,
        application.programId,
        requiredPermissions,
      );
    }
  }

  private async resolveScopedFilters(
    req: { user?: { adminId?: string } },
    brandId?: string,
    programId?: string,
    requiredPermissions?: readonly string[],
  ): Promise<{ brandId?: string; programId?: string; programIds?: string[] }> {
    const scope = await getRequestAdminScope(this.readPrisma, req);

    if (scope.kind === 'platform') {
      return { brandId, programId };
    }

    if (programId) {
      await assertProgramAccess(this.readPrisma, scope, programId);
      // In scope but missing the permission: 403, after the scope check above.
      if (requiredPermissions) {
        await assertProgramPermission(this.readPrisma, req.user, programId, requiredPermissions);
      }
      return { programId };
    }

    // A whole-brand filter is platform-only: assertBrandAccess always refuses here.
    if (brandId) {
      assertBrandAccess(scope, brandId);
      return { brandId };
    }

    const programIds = scope.allowedProgramIds ?? [];
    return {
      programIds: requiredPermissions
        ? await programIdsWithPermission(this.readPrisma, req.user, programIds, requiredPermissions)
        : programIds,
    };
  }

  // Scoring is a regular-admin job even though editing rubric weights (the
  // PUT programs/:id/scoring-rubrics/:stage route) is SuperAdmin-only. The
  // SuperAdmin-only rule for the interview gate override is enforced inside
  // UpsertApplicationReviewHandler, not by a route decorator here, because a
  // plain ADMIN must still be able to PUT a review normally. RolesGuard has
  // already confirmed the caller is at least ADMIN by the time this runs; this
  // only distinguishes ADMIN from SUPER_ADMIN for the handler's own gate check.
  private static resolveActingAdminRole(user: CurrentUserData): UserRole {
    const roles = Array.isArray(user.role) ? user.role : [user.role];
    return roles.includes(UserRole.SUPER_ADMIN) ? UserRole.SUPER_ADMIN : UserRole.ADMIN;
  }

  private validateDateRange(startDate?: string, endDate?: string): void {
    const isValidDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`));

    if (startDate && !isValidDate(startDate)) {
      throw new BadRequestException('Invalid startDate format. Expected YYYY-MM-DD.');
    }

    if (endDate && !isValidDate(endDate)) {
      throw new BadRequestException('Invalid endDate format. Expected YYYY-MM-DD.');
    }

    if (startDate && endDate && startDate > endDate) {
      throw new BadRequestException('startDate cannot be after endDate.');
    }
  }

  /**
   * `scoreStatus` accepts one value, a comma-separated list, or a repeated
   * param. One value stays a plain string so existing callers and cache keys
   * are unchanged; several become an array.
   */
  private parseScoreStatus(raw?: string | string[]): ScoreStatus | ScoreStatus[] | undefined {
    if (raw === undefined) return undefined;
    const values = (Array.isArray(raw) ? raw : [raw])
      .flatMap((v) => String(v).split(','))
      .map((v) => v.trim())
      .filter(Boolean);
    if (values.length === 0 || values.some((v) => !ApplicationsController.SCORE_STATUS_VALUES.has(v as ScoreStatus))) {
      throw new BadRequestException('Invalid scoreStatus value.');
    }
    const unique = [...new Set(values)] as ScoreStatus[];
    return unique.length === 1 ? unique[0] : unique;
  }

  private validateListFilters(params: {
    sortBy?: string;
    sortOrder?: string;
    category?: string;
    registrationPaymentStatus?: string;
    programPaymentStatus?: string;
    fundingDecision?: string;
    participationCategoryId?: string;
  }): void {
    if (params.sortBy && !ApplicationsController.SORT_BY_VALUES.has(params.sortBy as ListApplicationsSortBy)) {
      throw new BadRequestException('Invalid sortBy value.');
    }

    if (params.sortOrder && !ApplicationsController.SORT_ORDER_VALUES.has(params.sortOrder as ListApplicationsSortOrder)) {
      throw new BadRequestException('Invalid sortOrder value.');
    }

    if (params.category && !ApplicationsController.CATEGORY_VALUES.has(params.category as ApplicationCategory)) {
      throw new BadRequestException('Invalid category value.');
    }

    if (
      params.registrationPaymentStatus &&
      !ApplicationsController.PAYMENT_STATUS_VALUES.has(params.registrationPaymentStatus as PaymentStatus)
    ) {
      throw new BadRequestException('Invalid registrationPaymentStatus value.');
    }

    if (
      params.programPaymentStatus &&
      !ApplicationsController.PAYMENT_STATUS_VALUES.has(params.programPaymentStatus as PaymentStatus)
    ) {
      throw new BadRequestException('Invalid programPaymentStatus value.');
    }

    if (params.fundingDecision && !ApplicationsController.FUNDING_DECISION_VALUES.has(params.fundingDecision)) {
      throw new BadRequestException('Invalid fundingDecision value.');
    }

    if (params.participationCategoryId && !isUUID(params.participationCategoryId)) {
      throw new BadRequestException('Invalid participationCategoryId value.');
    }
  }

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Create a new application (admin)' })
  @ApiResponse({ status: 201, description: 'Application created successfully', type: ApplicationResponseDto })
  @ApiResponse({ status: 409, description: 'Application already exists' })
  // No @CacheInvalidate(['portal:*:${userId}']) here: this route is
  // admin-only (Roles ADMIN/SUPER_ADMIN below), so the decorator's
  // ${userId} would resolve to the acting ADMIN's own JWT id (see
  // cache-invalidation.interceptor.ts), never the participant's — the
  // pattern would never match a real key (audit M103/M120). The handler
  // invalidates the owning participant's portal cache directly instead.
  //
  // application:list:* IS still correct here (unlike portal:*:${userId}):
  // it carries no userId, so the interceptor's admin/participant mismatch
  // does not apply. Without it a newly created draft stays invisible in a
  // cached admin list page for up to 5 minutes (audit M106).
  @CacheInvalidate(['application:list:*'])
  @AuditTrail({ entityType: 'ParticipantApplication', action: ChangeType.create })
  async create(
    @Body() dto: CreateApplicationRequestDto,
    @Req() req: { user?: { adminId?: string } },
  ): Promise<ApplicationResponseDto> {
    this.logger.log(`Creating application for participant ${dto.participantId} in program ${dto.programId}`);
    // Platform-only: the body's participantId is not tied to the admin's brand,
    // so a scoped admin could pull another brand's participant into their
    // programme and read their record back. The dashboard never calls this.
    const scope = await getRequestAdminScope(this.readPrisma, req);
    if (scope.kind !== 'platform') {
      throw new ForbiddenException('This action is restricted to platform administrators.');
    }

    const command = new CreateApplicationCommand(
      dto.participantId,
      dto.programId,
      dto.applicationCategory,
      dto.motivationLetter,
      dto.achievements,
      dto.experiences,
      dto.documents,
      dto.requirementFiles,
      dto.twibbonLink,
      dto.pricingTierId,
    );

    return this.createApplicationHandler.execute(command);
  }

  @Get('export')
  // Free-text `search` is deliberately not recorded.
  @AuditTrail({ entityType: 'Program', action: ChangeType.create, selectFields: { id: true }, queryFields: ['brandId', 'programId', 'status', 'category', 'country', 'registrationPaymentStatus', 'programPaymentStatus', 'scoreStatus', 'fundingDecision', 'participationCategoryId', 'startDate', 'endDate'] })
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Export applications to CSV (admin)' })
  @ApiQuery({ name: 'brandId', required: true })
  @ApiQuery({ name: 'programId', required: false })
  @ApiQuery({ name: 'status', enum: ApplicationStatus, required: false })
  @ApiQuery({ name: 'category', enum: ApplicationCategory, required: false })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'country', required: false })
  @ApiQuery({ name: 'registrationPaymentStatus', enum: PaymentStatus, required: false })
  @ApiQuery({ name: 'programPaymentStatus', enum: PaymentStatus, required: false })
  @ApiQuery({ name: 'scoreStatus', enum: ScoreStatus, required: false })
  @ApiQuery({ name: 'fundingDecision', enum: ['awarded', 'not_awarded', 'none'], required: false })
  @ApiQuery({ name: 'participationCategoryId', required: false })
  // No sortBy/sortOrder here, deliberately: the export is always written in
  // the admin list's default order (createdAt ASC, id ASC) so that export row
  // N is screen row N. These two were documented for years and never read by
  // the handler, which is exactly how the export's real order got mis-stated.
  @ApiQuery({ name: 'startDate', required: false, description: 'Applied from date (YYYY-MM-DD)' })
  @ApiQuery({ name: 'endDate', required: false, description: 'Applied until date (YYYY-MM-DD)' })
  @ApiResponse({ status: 200, description: 'CSV file stream' })
  async export(
    @Query('brandId') brandId: string,
    @Query('programId') programId?: string,
    @Query('status') status?: ApplicationStatus,
    @Query('category') category?: ApplicationCategory,
    @Query('search') search?: string,
    @Query('country') country?: string,
    @Query('registrationPaymentStatus') registrationPaymentStatus?: PaymentStatus,
    @Query('programPaymentStatus') programPaymentStatus?: PaymentStatus,
    @Query('fundingDecision') fundingDecision?: 'awarded' | 'not_awarded' | 'none',
    @Query('participationCategoryId') participationCategoryId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('scoreStatus') rawScoreStatus?: string | string[],
    @Req() req?: { user?: { adminId?: string } },
  ): Promise<StreamableFile> {
    this.logger.log(`Exporting applications: brandId=${brandId}, programId=${programId}`);
    this.validateDateRange(startDate, endDate);
    this.validateListFilters({ registrationPaymentStatus, programPaymentStatus, fundingDecision, participationCategoryId });
    const scoreStatus = this.parseScoreStatus(rawScoreStatus);

    const scoped = await this.resolveScopedFilters(req ?? {}, brandId, programId, APPLICATION_READ_PERMISSIONS);

    // Handler is injected directly (practical CQRS pattern) because QueryBus
    // generic return type doesn't carry StreamableFile cleanly.
    const query = new ExportApplicationsQuery(
      scoped.brandId,
      scoped.programId,
      status,
      category,
      search,
      startDate,
      endDate,
      scoreStatus,
      scoped.programIds,
      country,
      registrationPaymentStatus,
      programPaymentStatus,
      fundingDecision,
      participationCategoryId,
    );
    return this.exportApplicationsHandler.execute(query);
  }

  @Get()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'List applications with filters (admin)' })
  @ApiQuery({ name: 'brandId', required: false })
  @ApiQuery({ name: 'programId', required: false })
  @ApiQuery({ name: 'participantId', required: false })
  @ApiQuery({ name: 'status', enum: ApplicationStatus, required: false })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'registrationPaymentStatus', enum: PaymentStatus, required: false })
  @ApiQuery({ name: 'programPaymentStatus', enum: PaymentStatus, required: false })
  @ApiQuery({ name: 'scoreStatus', enum: ScoreStatus, required: false })
  @ApiQuery({ name: 'fundingDecision', enum: ['awarded', 'not_awarded', 'none'], required: false })
  @ApiQuery({ name: 'participationCategoryId', required: false })
  @ApiQuery({ name: 'sortBy', required: false, enum: ['updatedAt', 'createdAt', 'submittedAt', 'participantName', 'country', 'status', 'registrationPaymentStatus', 'programPaymentStatus', 'scoreTotal', 'scoreStatus'] })
  @ApiQuery({ name: 'sortOrder', required: false, enum: ['asc', 'desc'] })
  @ApiQuery({ name: 'startDate', required: false, description: 'Applied from date (YYYY-MM-DD)' })
  @ApiQuery({ name: 'endDate', required: false, description: 'Applied until date (YYYY-MM-DD)' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'offset', required: false, type: Number })
  @ApiResponse({ status: 200, description: 'Applications retrieved successfully', type: ApplicationListResponseDto })
  async findAll(
    @Query('brandId') brandId?: string,
    @Query('programId') programId?: string,
    @Query('participantId') participantId?: string,
    @Query('status') status?: ApplicationStatus,
    @Query('category') category?: ApplicationCategory,
    @Query('search') search?: string,
    @Query('country') country?: string,
    @Query('registrationPaymentStatus') registrationPaymentStatus?: PaymentStatus,
    @Query('programPaymentStatus') programPaymentStatus?: PaymentStatus,
    @Query('scoreStatus') rawScoreStatus?: string | string[],
    @Query('fundingDecision') fundingDecision?: 'awarded' | 'not_awarded' | 'none',
    @Query('participationCategoryId') participationCategoryId?: string,
    @Query('sortBy') sortBy?: ListApplicationsSortBy,
    @Query('sortOrder') sortOrder?: ListApplicationsSortOrder,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Req() req?: { user?: { adminId?: string } },
  ): Promise<ApplicationListResponseDto> {
    this.logger.log(`Listing applications with filters: brandId=${brandId}, programId=${programId}`);
    this.validateDateRange(startDate, endDate);
    this.validateListFilters({
      sortBy,
      sortOrder,
      category,
      registrationPaymentStatus,
      programPaymentStatus,
      fundingDecision,
      participationCategoryId,
    });
    const scoreStatus = this.parseScoreStatus(rawScoreStatus);

    const scoped = await this.resolveScopedFilters(req ?? {}, brandId, programId, APPLICATION_READ_PERMISSIONS);
    if (scoped.programIds) {
      // This listing filters on one brand or one program at a time, so an admin
      // holding only program assignments has to name which one.
      throw new ForbiddenException('Specify a programId you have access to.');
    }
    // Everything below (including the cache key) uses the scoped values, so two
    // admins with different scopes can never share a cached page.
    brandId = scoped.brandId;
    programId = scoped.programId;

    const actualLimit = ApplicationsController.parseLimit(limit);
    const actualOffset = ApplicationsController.parseOffset(offset);

    // Cache strategy: Only cache the first 5 pages to avoid cache pollution with deep pagination
    // 5 pages * 20 items = 100 items. Roughly covering "recent" items.
    const shouldCache = actualOffset < (actualLimit * 5);
    let cacheKey = '';

    if (shouldCache) {
      // Create a deterministic cache key based on all filters
      const filterParams = JSON.stringify({
        participantId,
        status,
        category,
        search,
        country,
        registrationPaymentStatus,
        programPaymentStatus,
        scoreStatus,
        fundingDecision,
        participationCategoryId,
        sortBy,
        sortOrder,
        startDate,
        endDate,
        limit: actualLimit,
        offset: actualOffset,
      });
      // We hash the params to keep the key length manageable, or just use stringified if short enough.
      // For simplicity/readability in redis, we'll use a simple string representation if it's not too long, 
      // but here we can just use the stringified JSON.
      cacheKey = CACHE_KEYS.APPLICATION_LIST(brandId, programId, filterParams);

      try {
        const cached = await this.cacheService.get<ApplicationListResponseDto>(cacheKey);
        if (cached) {
          return cached;
        }
      } catch (e) {
        this.logger.error('Cache get error', e);
      }
    }

    const query = new ListApplicationsQuery({
      brandId,
      programId,
      participantId,
      status,
      category,
      search,
      country,
      registrationPaymentStatus,
      programPaymentStatus,
      scoreStatus,
      fundingDecision,
      participationCategoryId,
      sortBy,
      sortOrder,
      startDate,
      endDate,
      limit: actualLimit,
      offset: actualOffset,
    });

    const result = await this.listApplicationsHandler.execute(query);

    // Enrich applications with participant data and payment statuses via single batch lookup
    if (result.applications.length > 0) {
      const appIds = result.applications.map(a => a.id);
      const enriched = await this.readPrisma.participantApplication.findMany({
        where: { id: { in: appIds } },
        select: {
          id: true,
          registrationPaymentStatus: true,
          programPaymentStatus: true,
          participant: {
            include: { user: { select: { id: true, email: true } } },
          },
        },
      });
      const enrichMap = new Map(enriched.map(e => [e.id, e]));
      result.applications = result.applications.map(app => {
        const e = enrichMap.get(app.id);
        if (!e) return app;
        const p = e.participant;
        return {
          ...app,
          registrationPaymentStatus: e.registrationPaymentStatus,
          programPaymentStatus: e.programPaymentStatus,
          participant: p ? {
            id: p.id,
            fullName: p.fullName,
            nickName: p.nickName,
            email: (p as any).user?.email ?? null,
            phoneCountryCode: p.phoneCountryCode,
            phoneNumber: p.phoneNumber,
            originCountry: p.originCountry,
            originCity: p.originCity,
            nationality: p.nationality,
            gender: p.gender,
            profilePictureUrl: p.profilePictureUrl,
          } : undefined,
        };
      });
    }

    if (shouldCache) {
      try {
        await this.cacheService.set(cacheKey, result, CACHE_TTL.MEDIUM); // 5 minutes TTL
      } catch (e) {
        this.logger.error('Cache set error', e);
      }
    }

    return result;
  }

  @Get('registration-fee-mismatches')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'List applications whose paid/processing registration fee no longer matches their current category (admin)' })
  @ApiQuery({ name: 'programId', required: true })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'offset', required: false, type: Number })
  @ApiResponse({ status: 200, description: 'Mismatches retrieved successfully', type: RegistrationFeeMismatchListResponseDto })
  async findRegistrationFeeMismatches(
    @Query('programId') programId: string,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Req() req?: { user?: { adminId?: string } },
  ): Promise<RegistrationFeeMismatchListResponseDto> {
    if (!programId) {
      throw new BadRequestException('programId is required.');
    }

    // Same scoping as the plain list endpoint: a brand/assigned-scope admin
    // can only run this against a program they're actually allowed to see.
    const scoped = await this.resolveScopedFilters(req ?? {}, undefined, programId, FEE_MISMATCH_READ_PERMISSIONS);
    if (scoped.programIds) {
      throw new ForbiddenException('Specify a programId you have access to.');
    }

    const query = new RegistrationFeeMismatchesQuery(
      scoped.programId as string,
      ApplicationsController.parseLimit(limit),
      ApplicationsController.parseOffset(offset),
    );
    return this.registrationFeeMismatchesHandler.execute(query);
  }

  @Get('documents/review-queue')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'List agreement letters for admin review, program-scoped (admin)' })
  @ApiQuery({ name: 'programId', required: true })
  @ApiQuery({ name: 'status', required: false, enum: ['uploaded', 'approved', 'rejected', 'revision_requested'] })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'offset', required: false, type: Number })
  async getDocumentReviewQueue(
    @Query('programId') programId: string,
    @Query('status') status?: DocumentReviewStatus,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Req() req?: { user?: { adminId?: string } },
  ) {
    if (!programId) {
      throw new BadRequestException('programId is required.');
    }
    if (status && !['uploaded', 'approved', 'rejected', 'revision_requested'].includes(status)) {
      throw new BadRequestException('Invalid status filter.');
    }

    // Same scoping as the plain list endpoint: a brand/assigned-scope admin
    // can only run this against a program they're actually allowed to see.
    const scoped = await this.resolveScopedFilters(req ?? {}, undefined, programId, DOCUMENT_QUEUE_READ_PERMISSIONS);
    if (scoped.programIds) {
      throw new ForbiddenException('Specify a programId you have access to.');
    }

    const query = new GetDocumentReviewQueueQuery(
      scoped.programId as string,
      status ?? 'uploaded',
      ApplicationsController.parseLimit(limit),
      ApplicationsController.parseOffset(offset),
    );
    return this.getDocumentReviewQueueHandler.execute(query);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Get application by ID (admin)' })
  @ApiResponse({ status: 200, description: 'Application retrieved successfully', type: ApplicationResponseDto })
  @ApiResponse({ status: 404, description: 'Application not found' })
  async findOne(
    @Param('id') id: string,
    @Query('includeRelations') includeRelations: boolean | undefined,
    @Req() req: { user?: { adminId?: string } },
  ): Promise<ApplicationResponseDto> {
    this.logger.log(`Getting application ${id}`);
    await this.assertCanReviewApplication(req, id, APPLICATION_READ_PERMISSIONS);

    const query = new GetApplicationQuery(id, includeRelations);
    return this.getApplicationHandler.execute(query);
  }

  @Put(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Update application (draft only, admin)' })
  @ApiResponse({ status: 200, description: 'Application updated successfully', type: ApplicationResponseDto })
  @ApiResponse({ status: 400, description: 'Cannot edit non-draft application' })
  @ApiResponse({ status: 404, description: 'Application not found' })
  // See create() above: admin-only route, so @CacheInvalidate's ${userId}
  // would resolve to the acting admin, not the participant (M103/M120).
  // UpdateApplicationHandler invalidates the participant's cache directly.
  // application:list:* is still invalidated here (audit M106) — this is the
  // one route that can change applicationCategory/pricingTierId, both of
  // which surface in the cached admin list.
  @CacheInvalidate(['application:list:*'])
  @AuditTrail({ entityType: 'ParticipantApplication', action: ChangeType.update })
  async update(
    @Param('id') id: string,
    @Body() dto: UpdateApplicationRequestDto,
    @Req() req: { user?: { adminId?: string } },
  ): Promise<ApplicationResponseDto> {
    this.logger.log(`Updating application ${id}`);
    await this.assertCanReviewApplication(req, id, APPLICATION_WRITE_PERMISSIONS);

    const command = new UpdateApplicationCommand(id, dto);
    return this.updateApplicationHandler.execute(command);
  }

  @Post(':id/switch-category')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Switch application category' })
  @ApiResponse({ status: 200, description: 'Application category switched successfully', type: ApplicationResponseDto })
  @ApiResponse({ status: 400, description: 'Cannot switch category due to status or payments' })
  @ApiResponse({ status: 404, description: 'Application not found' })
  // application:list:* is required: the admin FF/SF tabs are cached for 5
  // minutes keyed on the category filter, so without it a moved participant
  // stays in the old tab (and is missing from the new one) until TTL expiry.
  // The portal:*:${userId} pattern only covers the participant's own caches
  // (and resolves to the admin's id when an admin calls this).
  @CacheInvalidate(['portal:*:${userId}', 'application:list:*'])
  @AuditTrail({ entityType: 'ParticipantApplication', action: ChangeType.update })
  async switchCategory(
    @Param('id') id: string,
    @Body() dto: SwitchApplicationCategoryRequestDto,
    @CurrentUser() user: CurrentUserData,
    @Req() req: { user?: { adminId?: string } },
  ): Promise<ApplicationResponseDto> {
    this.logger.log(`Switching category for application ${id} to ${dto.targetCategory}`);
    // Participants (no adminId) keep the handler's ownership check; admins are scoped.
    if (user.adminId) {
      await this.assertCanReviewApplication(req, id, REVIEW_WRITE_PERMISSIONS);
    }

    // user.adminId is only set for admin principals, so participants keep the
    // ownership check while the reviewer queue can fix a miscategorised
    // applicant. resolveActingAdminId is deliberately NOT used here: it throws
    // for participants, and this endpoint serves both.
    const command = new SwitchApplicationCategoryCommand(
      id,
      dto.targetCategory,
      user.userId,
      user.adminId,
      dto.overrideReason,
    );
    return this.switchApplicationCategoryHandler.execute(command);
  }

  @Post(':id/submit')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Submit application (admin; participants use /portal/submissions/submit)' })
  @ApiResponse({ status: 200, description: 'Application submitted successfully', type: ApplicationResponseDto })
  @ApiResponse({ status: 400, description: 'Application cannot be submitted' })
  @ApiResponse({ status: 404, description: 'Application not found' })
  // See create() above: admin-only route, so @CacheInvalidate's ${userId}
  // would resolve to the acting admin, not the participant (M103/M120).
  // SubmitApplicationHandler invalidates the participant's cache directly.
  // application:list:* is still invalidated here (audit M106): this is a
  // status change (draft -> submitted) and only upsertReview busted this
  // cache before, so an admin's list page showed the pre-submit status for
  // up to 5 minutes.
  @CacheInvalidate(['application:list:*'])
  @AuditTrail({ entityType: 'ParticipantApplication', action: ChangeType.status_change })
  async submit(
    @Param('id') id: string,
    @Body('participantId') participantId: string,
    @Req() req: { user?: { adminId?: string } },
  ): Promise<ApplicationResponseDto> {
    this.logger.log(`Submitting application ${id}`);
    await this.assertCanReviewApplication(req, id, APPLICATION_PAYMENT_WRITE_PERMISSIONS);

    const command = new SubmitApplicationCommand(id, participantId);
    return this.submitApplicationHandler.execute(command);
  }

  /**
   * PATCH /applications/:id/submission-data
   *
   * ADMIN ONLY — edits a participant's submission data after it has been locked
   * (post-submit).  Bypasses the draft-only edit guard intentionally so admins
   * can correct typos (e.g. names) that would otherwise propagate to ID cards,
   * certificates, and LoA documents.
   *
   * Auth: requires an admin/super-admin role (RolesGuard) on top of a valid JWT,
   * and the admin must be scoped to the application's programme.
   * This mutation bypasses the submission lock, so it must never be reachable by
   * a participant token.
   *
   * Every edit is recorded in application_edit_history with a required `reason`.
   */
  @Patch(':id/submission-data')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Admin: edit submission data of a locked application' })
  @ApiResponse({
    status: 200,
    description: 'Submission data updated and audit record created',
    schema: {
      properties: {
        success: { type: 'boolean' },
        applicationId: { type: 'string' },
        editHistoryId: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 404, description: 'Application not found' })
  @ApiResponse({ status: 400, description: 'Validation error in payload' })
  // AdminUpdateSubmissionHandler already invalidates the participant's own
  // portal cache correctly (it resolves userId from the application row, not
  // the JWT), so no @CacheInvalidate(['portal:*:${userId}']) was ever needed
  // here. application:list:* is new (audit M106): personalData edits here can
  // change participantName/country, which the admin list caches and filters
  // on, and nothing previously busted that cache for this route.
  @CacheInvalidate(['application:list:*'])
  @AuditTrail({ entityType: 'ParticipantApplication', action: ChangeType.update })
  async adminUpdateSubmission(
    @Param('id') id: string,
    @Body() dto: AdminUpdateSubmissionDto,
    @CurrentUser() user: CurrentUserData,
    @Req() req: { user?: { adminId?: string } },
  ): Promise<{ success: boolean; applicationId: string; editHistoryId: string }> {
    await this.assertCanReviewApplication(req, id, APPLICATION_WRITE_PERMISSIONS);
    this.logger.log(
      `Admin ${user.userId} editing submission data for application ${id}: ${dto.reason}`,
    );

    const command = new AdminUpdateSubmissionCommand(
      id,
      user.userId,
      dto.reason,
      dto.personalData,
      dto.essayAnswers,
      dto.participant,
      dto.application,
    );

    return this.adminUpdateSubmissionHandler.execute(command);
  }

  /**
   * Admin: edit history of one application (newest first, max 100).
   * Scope: same programme-scope rule as review(); history exposes old PII
   * values so a programme-scoped admin may only read their programmes' rows.
   */
  @Get(':id/edit-history')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Admin: list submission edit history of an application' })
  @ApiResponse({ status: 200, description: 'Edit history, newest first (max 100)' })
  @ApiResponse({ status: 404, description: 'Application not found or not in scope' })
  async getEditHistory(
    @Param('id') id: string,
    @Req() req: { user?: { adminId?: string } },
  ): Promise<ApplicationEditHistoryEntryDto[]> {
    await this.assertCanReviewApplication(req, id, APPLICATION_READ_PERMISSIONS);
    return this.getApplicationEditHistoryHandler.execute(new GetApplicationEditHistoryQuery(id));
  }

  @Post(':id/payment-intent')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create Registration Payment Intent (admin; participants use /portal/payments)' })
  @ApiResponse({ status: 201, description: 'Payment Intent created' })
  // See create() above: admin-only route, so @CacheInvalidate's ${userId}
  // would resolve to the acting admin, not the participant (M103/M120).
  // Also note the @Body('userId') below is actually a Participant.id, not a
  // users.id — see the handler's own comment on that distinction.
  // CreateRegistrationPaymentIntentHandler invalidates the participant's
  // cache directly using the users.id it already resolves.
  async createPaymentIntent(
    @Param('id') id: string,
    @Body('userId') userId: string,
    @Req() req: { user?: { adminId?: string } },
  ) {
    this.logger.log(`Creating payment intent for application ${id}`);
    await this.assertCanReviewApplication(req, id, APPLICATION_PAYMENT_WRITE_PERMISSIONS);
    const command = new CreateRegistrationPaymentIntentCommand(id, userId);
    return this.createRegistrationPaymentIntentHandler.execute(command);
  }

  // GET/PUT :applicationId/review are the scoring-rubric review endpoints
  // (Task 7/8). They intentionally use the param name `:applicationId`
  // instead of the legacy `:id` used by POST :id/review directly below.
  // NestJS routes by HTTP verb + path together, so a differing param NAME
  // at the same path position is legal and does not collide with the
  // legacy POST route, but it is easy to misread as a conflict. The
  // legacy POST :id/review endpoint is scheduled for cleanup in Task 9;
  // until then both coexist on this controller.
  @Get(':applicationId/review')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Get an application review (scoring rubric) for a stage (admin)' })
  @ApiQuery({ name: 'stage', enum: ScoringStage, required: true })
  @ApiResponse({ status: 200, description: 'Review retrieved (or an empty draft shape if none exists yet)', type: ApplicationReviewResponseDto })
  @ApiResponse({ status: 400, description: 'Missing or invalid stage query param' })
  @ApiResponse({ status: 404, description: 'Application not found' })
  async getReview(
    @Param('applicationId') applicationId: string,
    @Query('stage', new ParseEnumPipe(ScoringStage)) stage: ScoringStage,
    @Req() req: { user?: { adminId?: string } },
  ): Promise<ApplicationReviewResponseDto> {
    await this.assertCanReviewApplication(req, applicationId, REVIEW_READ_PERMISSIONS);
    return this.getApplicationReviewHandler.execute(new GetApplicationReviewQuery(applicationId, stage));
  }

  @Put(':applicationId/review')
  @AuditTrail({ entityType: 'ApplicationReview', action: ChangeType.update, idParam: 'applicationId' })
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Create or update an application review (scoring rubric) for a stage (admin)' })
  @ApiQuery({ name: 'stage', enum: ScoringStage, required: true })
  @ApiResponse({ status: 200, description: 'Review saved', type: ApplicationReviewResponseDto })
  @ApiResponse({ status: 400, description: 'Missing/invalid stage query param, or invalid review items' })
  @ApiResponse({ status: 404, description: 'Application not found' })
  @ApiResponse({ status: 409, description: 'No active rubric for this stage, or the interview gate is closed' })
  // Submitting a review writes scoreTotal/scoreStatus onto participantApplication
  // (see UpsertApplicationReviewHandler), and those fields are exposed through
  // ApplicationResponseDto, which findAll() above caches under
  // CACHE_KEYS.APPLICATION_LIST for CACHE_TTL.MEDIUM (5 minutes). Without this,
  // an admin who scores an application keeps seeing the pre-review score/status
  // in the list for up to 5 minutes.
  @CacheInvalidate(['application:list:*'])
  async upsertReview(
    @Param('applicationId') applicationId: string,
    @Query('stage', new ParseEnumPipe(ScoringStage)) stage: ScoringStage,
    @Body() dto: UpsertApplicationReviewRequestDto,
    @CurrentUser() user: CurrentUserData,
    @Req() req: { user?: { adminId?: string } },
  ): Promise<ApplicationReviewResponseDto> {
    await this.assertCanReviewApplication(req, applicationId, REVIEW_WRITE_PERMISSIONS);
    // actingAdminId/actingAdminRole MUST come from the authenticated JWT
    // principal, never from the request body or a query param. Same
    // attribution-forgery rule Task 6 applied to createdById.
    // UpsertApplicationReviewRequestDto has no actingAdminId/overrideById/
    // createdById/totalScore/scoreStatus fields, so none of those can flow
    // through dto.* here even before the global whitelist pipe rejects them.
    // actingAdminId must be the admins.id (ApplicationReview.reviewerId and
    // .overrideById are FKs to admins(id), not users(id)); resolveActingAdminId
    // throws rather than silently falling back to user.userId.
    const command = new UpsertApplicationReviewCommand(
      applicationId,
      stage,
      resolveActingAdminId(user),
      ApplicationsController.resolveActingAdminRole(user),
      {
        status: dto.status,
        notes: dto.notes,
        items: dto.items.map((item) => ({
          criterionId: item.criterionId,
          score: item.score,
          notes: item.notes,
        })),
        overrideReason: dto.overrideReason,
      },
    );

    return this.upsertApplicationReviewHandler.execute(command);
  }

  @Post(':applicationId/documents/:documentId/review')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Review a participant-uploaded signed agreement letter (admin only)' })
  @ApiResponse({ status: 200, description: 'Document reviewed' })
  @ApiResponse({ status: 400, description: 'Missing note on reject/request_revision' })
  @ApiResponse({ status: 404, description: 'Application or document not found' })
  @ApiResponse({ status: 409, description: 'Document is not in a reviewable state' })
  // Mirrors assertCanReviewApplication's programme-scope rule (see review()
  // below): the acting admin must be scoped to the programme the
  // APPLICATION belongs to, read from the row, never trusted from the path.
  @AuditTrail({ entityType: 'ParticipantDocument', action: ChangeType.update, idParam: 'documentId' })
  async reviewDocument(
    @Param('applicationId') applicationId: string,
    @Param('documentId') documentId: string,
    @Body() dto: ReviewDocumentRequestDto,
    @CurrentUser() user: CurrentUserData,
    @Req() req: { user?: { adminId?: string } },
  ) {
    await this.assertCanReviewApplication(req, applicationId, REVIEW_WRITE_PERMISSIONS);

    const command = new ReviewDocumentCommand(
      applicationId,
      documentId,
      resolveActingAdminId(user),
      dto.action,
      dto.note,
    );

    return this.reviewDocumentHandler.execute(command);
  }

  @Post(':id/review')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Review application (admin only)' })
  @ApiResponse({ status: 200, description: 'Application reviewed successfully', type: ApplicationResponseDto })
  @ApiResponse({ status: 400, description: 'Application cannot be reviewed' })
  @ApiResponse({ status: 404, description: 'Application not found' })
  // ReviewApplicationHandler already invalidates the participant's own
  // portal cache correctly (it resolves userId from application.participantId,
  // not the JWT). application:list:* is new (audit M106): accept/reject/
  // waitlist is a status change, the exact case upsertReview's own comment
  // above warns about, but this route never carried the invalidation.
  @CacheInvalidate(['application:list:*'])
  @AuditTrail({ entityType: 'ParticipantApplication', action: ChangeType.status_change })
  async review(
    @Param('id') id: string,
    @Body() dto: ReviewApplicationRequestDto,
    @CurrentUser() user: CurrentUserData,
    @Req() req: { user?: { adminId?: string } },
  ): Promise<ApplicationResponseDto> {
    // SCOPE CHECK. Without this the route carried only JwtAuthGuard + @Roles,
    // and the handler goes straight from findById to canReview with no tenant
    // assertion anywhere — so ANY admin of ANY brand could review ANY
    // application by id. Reviewing is not a read: the accept path cancels that
    // application's invoices and rewrites its registration payment status.
    //
    // Asserted on the programme the APPLICATION belongs to, read from the row,
    // not on anything the caller supplied. There is no programId in the path or
    // the body to be diverged from it, which is the whole reason this shape is
    // safe where a route param would not be (see addGallery in
    // program-content.controller.ts for the case where they can diverge).
    //
    // orNotFound collapses "no such application" and "not yours" into the same
    // 404, so the status code cannot be used to probe which application ids
    // exist in another brand. Same rule N23 applied to programme ids.
    await this.assertCanReviewApplication(req, id, REVIEW_WRITE_PERMISSIONS);

    // reviewerId MUST come from the authenticated JWT principal, never from
    // the request body, same attribution-forgery rule Task 6/8b applied to
    // createdById/actingAdminId. ReviewApplicationRequestDto has no
    // reviewerId field, so a body-supplied one cannot flow through dto.*
    // here even before the global whitelist pipe rejects it.
    // ParticipantApplication.reviewedBy is a bare Uuid with no FK, so passing
    // user.userId here would not throw, but it would be a silent semantic
    // change: the dashboard previously sent the admin profile id. Use the
    // admin id for consistency with the FK-backed scoring writes above.
    const actingAdminId = resolveActingAdminId(user);
    this.logger.log(`Reviewing application ${id} by reviewer ${actingAdminId}`);

    const command = new ReviewApplicationCommand(
      id,
      actingAdminId,
      dto.status,
      dto.reviewerNotes,
      dto.approvalMode,
    );

    return this.reviewApplicationHandler.execute(command);
  }

  @Post(':id/withdraw')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Withdraw application (admin)' })
  @ApiResponse({ status: 200, description: 'Application withdrawn successfully', type: ApplicationResponseDto })
  @ApiResponse({ status: 400, description: 'Application cannot be withdrawn' })
  @ApiResponse({ status: 404, description: 'Application not found' })
  // See create() above: admin-only route, so @CacheInvalidate's ${userId}
  // would resolve to the acting admin, not the participant (M103/M120).
  // WithdrawApplicationHandler invalidates the participant's cache directly.
  // application:list:* is still invalidated here (audit M106): withdraw is a
  // status change and only upsertReview busted this cache before, so an
  // admin's list page showed the application as active for up to 5 minutes
  // after a withdrawal.
  @CacheInvalidate(['application:list:*'])
  @AuditTrail({ entityType: 'ParticipantApplication', action: ChangeType.status_change })
  async withdraw(
    @Param('id') id: string,
    @CurrentUser() user: CurrentUserData,
    @Req() req: { user?: { adminId?: string } },
  ): Promise<ApplicationResponseDto> {
    this.logger.log(`Withdrawing application ${id}`);
    await this.assertCanReviewApplication(req, id, APPLICATION_WRITE_PERMISSIONS);

    // The actor comes from the JWT, never the body. withdrawn_by is a real FK to
    // users(id) and status_history.changedBy is the audit trail for this action -
    // a client-supplied id would let any admin attribute a withdrawal to anyone.
    const command = new WithdrawApplicationCommand(id, user.userId);
    return this.withdrawApplicationHandler.execute(command);
  }
}
