import {
    Controller,
    Get,
    Post,
    Patch,
    Put,
    Delete,
    Body,
    Param,
    UseGuards,
    Query,
    HttpException,
    BadRequestException,
    NotFoundException,
    ForbiddenException,
    Res,
    Logger
} from '@nestjs/common';
import { Response } from 'express';
import { Readable } from 'stream';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth, ApiBody, ApiQuery, ApiParam } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { JwtAuthGuard } from '@modules/auth/infrastructure/guards/jwt-auth.guard';
import { RolesGuard } from '@modules/auth/infrastructure/guards/roles.guard';
import { Roles } from '@modules/auth/application/decorators/roles.decorator';
import { UserRole } from '@core/entities/user.entity';
import { CreatePaymentMethodDto, UpdatePaymentMethodDto } from './dto/admin-payment-method.dto';
import { UpsertProgramMethodDto, BulkUpsertProgramMethodsDto } from './dto/program-payment-method.dto';
import { NotifyPaymentIssueDto } from './dto/notify-payment-issue.dto';
import { ResendReceiptDto } from './dto/resend-receipt.dto';
import { FileServiceClient } from '@modules/files/infrastructure/clients/file-service.client';
import { CurrentUser, CurrentUserData } from '@shared/decorators/current-user.decorator';
import { AuditTrail } from '@shared/decorators/audit-trail.decorator';
import { assertProgramAccess, getRequestAdminScope, orNotFound } from '@shared/guards/admin-scope.guard';
import { assertProgramPermission } from '@shared/guards/admin-permission.guard';
import { ChangeType, PaymentStatus, Prisma } from '@prisma/client';

import { CacheService } from '@shared/infrastructure/cache/cache.service';
import { CACHE_KEYS, CACHE_TTL } from '@shared/constants/cache-keys';
import { PaymentServiceHttpClient } from '../infrastructure/services/payment-service-http.client';
import { PaymentGatewayClient } from '../infrastructure/services/payment-gateway.client';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { PrismaReadService } from '@shared/infrastructure/prisma/prisma-read.service';
import { RabbitMQProducerService } from '@shared/infrastructure/rabbitmq/rabbitmq-producer.service';
import {
    buildParticipantPaymentsUrl as buildParticipantPaymentsDashboardUrl,
    buildParticipantInvoiceUrl,
} from '@modules/payments/application/utils/participant-dashboard-url.util';
import { isManualPaymentMethod } from '@modules/payments/application/utils/payment-method.util';
import {
    buildInvoiceWhere,
    obsoleteRegistrationFeeInvoiceIdsSql,
    buildExcludeObsoleteWhere,
    resolvePayerTypeFilter,
    STUCK_PROCESSING_THRESHOLD_MS,
    INVOICE_ID_RE,
} from '@modules/payments/application/services/invoice-where.builder';
import { extractDownstreamMessage } from './downstream-error.util';
import { findPaidSiblingInvoice, supersededByPaidInvoiceReason } from '@shared/utils/paid-sibling-invoice.util';
// Reuse the participant-country normalization already built for demographic
// analytics rather than writing a second COALESCE/humanize pass here.
import { NATIONALITY_EXPR, toCountryName } from '@modules/stats/participant-analytics.service';

// Ranked per-country breakdown for the payments dashboard's country chart.
// paidCount is the ranking metric (currency-agnostic); amounts are broken out
// per currency since IDR and USD invoices can't be summed meaningfully.
interface PaymentsByCountryRow {
    country: string;
    paidCount: number;
    amounts: { currency: string; amount: number }[];
}
interface PaymentsByCountryResponse {
    data: PaymentsByCountryRow[];
    totalPaidCount: number;
    unknownCount: number;
}

// Payments list page header numbers and filter facets (see loadInvoiceListAggregates).
interface InvoiceListAggregates {
    summary: Record<string, { count: number; amount: number }>;
    overallSummary: Record<string, { count: number; amount: number }>;
    metrics: {
        totalInvoices: number;
        totalAmount: number;
        paidAmount: number;
        outstandingAmount: number;
        collectionRate: number;
        averagePaidAmount: number;
    };
    filters: {
        tiers: Array<{ id: string; name: string; feeType: string }>;
        paymentMethods: Array<{ value: string; label: string; count: number }>;
        currencies: Array<{ value: string; count: number }>;
        applicationStatuses: Array<{ value: string; count: number }>;
        invoiceStatuses: Array<{ value: string; count: number }>;
        followUpStatuses: Array<{ value: string; count: number }>;
        feeTypes: Array<{ value: string; count: number }>;
    };
}

const INVOICE_LIST_MAX_LIMIT = 100;
// Participant detail Payments tab: one applicant's full history in one page.
const SINGLE_APPLICATION_INVOICE_MAX_LIMIT = 200;

// notify-payment-issue (audit M154): concurrent publish count per chunk. Bounds
// how many confirm-channel round trips are in flight at once against a single
// RabbitMQ channel/connection, while still processing well ahead of one strictly
// sequential await per invoice. See notifyPaymentIssue below.
const NOTIFY_PAYMENT_ISSUE_BATCH_SIZE = 50;

// Money-moving actions need payments:write;
// payments:read (Digital Marketing, Program Admin) only views. The per-program
// method overlay is program configuration, so program:write also counts there.
const PAYMENT_WRITE_PERMISSIONS = ['payments:write'];
// Read-level twin: the dashboard's payments menu rule. Invoices carry payer
// names, emails and proofs, so being in the programme's scope is not enough.
const INVOICE_READ_PERMISSIONS = ['payments:read', 'payments:write', 'program:write'];
const PROGRAM_PAYMENT_CONFIG_PERMISSIONS = ['payments:write', 'program:write'];
// Mailing a participant about their own invoice (resending a paid receipt, a
// payment-help email) is a support reply, not a money move; program:write runs
// the programme, so it counts too.
const PARTICIPANT_PAYMENT_SUPPORT_PERMISSIONS = ['payments:write', 'support:write', 'program:write'];

@ApiTags('Admin Payments')
@Controller('admin/payments')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@ApiBearerAuth()
export class PaymentAdminController {
    private static readonly PARTICIPANT_CANCELLATION_REASON = 'Cancelled by participant';
    private readonly paymentServiceInternalKey: string;
    private readonly logger = new Logger(PaymentAdminController.name);

    constructor(
        private readonly paymentServiceClient: PaymentServiceHttpClient,
        private readonly paymentGatewayClient: PaymentGatewayClient,
        private readonly configService: ConfigService,
        private readonly fileService: FileServiceClient,
        private readonly cacheService: CacheService,
        private readonly prisma: PrismaService,
        private readonly readPrisma: PrismaReadService,
        private readonly rabbitmqProducer: RabbitMQProducerService,
    ) {
        this.logger.log("Using HTTP Payment Admin Controller");
        this.paymentServiceInternalKey = this.configService.get<string>('PAYMENT_SERVICE_INTERNAL_KEY', '');
    }

    // ─── Invoice Endpoints ────────────────────────────────────────────────────────

    @Get('invoices')
    @ApiOperation({ summary: 'List invoices for a program (Admin)' })
    @ApiQuery({ name: 'programId', required: true })
    @ApiQuery({ name: 'applicationId', required: false, description: 'Only invoices of this application (UUID, must belong to programId)' })
    @ApiQuery({ name: 'page', required: false })
    @ApiQuery({ name: 'limit', required: false })
    @ApiQuery({ name: 'status', required: false })
    @ApiQuery({ name: 'search', required: false })
    @ApiQuery({ name: 'paymentMethod', required: false })
    @ApiQuery({ name: 'tierId', required: false })
    @ApiQuery({ name: 'feeType', required: false })
    @ApiQuery({ name: 'applicationStatus', required: false })
    @ApiQuery({
        name: 'followUpStatus',
        required: false,
        description:
            'participant_cancelled | payment_cancelled_issue | payment_failed | manual_proof_rejected | payment_processing_stuck | all_problems',
    })
    @ApiQuery({ name: 'currency', required: false })
    @ApiQuery({ name: 'dateFrom', required: false, description: 'Invoice createdAt start (ISO date)' })
    @ApiQuery({ name: 'dateTo', required: false, description: 'Invoice createdAt end (ISO date)' })
    @ApiQuery({ name: 'paidFrom', required: false, description: 'Invoice paidAt start (ISO date)' })
    @ApiQuery({ name: 'paidTo', required: false, description: 'Invoice paidAt end (ISO date)' })
    @ApiQuery({ name: 'minAmount', required: false })
    @ApiQuery({ name: 'maxAmount', required: false })
    @ApiQuery({ name: 'sortBy', required: false, description: 'createdAt | paidAt | amount | updatedAt' })
    @ApiQuery({ name: 'sortOrder', required: false, description: 'asc | desc' })
    @ApiQuery({ name: 'cursor', required: false, description: 'Opaque cursor token for seek pagination' })
    async listInvoices(@Query() query: Record<string, string>, @CurrentUser() user?: CurrentUserData) {
        const {
            programId,
            applicationId,
            page = '1',
            limit = '20',
            status,
            search,
            paymentMethod,
            tierId,
            feeType,
            applicationStatus,
            followUpStatus,
            payerType,
            currency,
            dateFrom,
            dateTo,
            paidFrom,
            paidTo,
            minAmount,
            maxAmount,
            sortBy = 'updatedAt',
            sortOrder = 'desc',
            cursor,
        } = query;

        if (!programId) throw new HttpException('programId is required', 400);
        await this.assertCanAccessProgram(user, programId, INVOICE_READ_PERMISSIONS);

        // Validated here (before the obsolete-invoice query) so an invalid payerType
        // 400s immediately rather than after an unnecessary DB round trip.
        // buildInvoiceWhere() re-validates internally too, so any other caller
        // (e.g. the reporting export) gets the same guarantee even if it skips this.
        resolvePayerTypeFilter(payerType);

        // One application's invoices (participant detail Payments tab): rows only,
        // none of the program-wide summary/metrics/facet queries below.
        const isSingleApplication = Boolean(applicationId?.trim());
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const maxLimit = isSingleApplication ? SINGLE_APPLICATION_INVOICE_MAX_LIMIT : INVOICE_LIST_MAX_LIMIT;
        const limitNum = Math.min(Math.max(1, parseInt(limit, 10) || 20), maxLimit);
        const skip = (pageNum - 1) * limitNum;
        const sortDirection = this.parseSortOrder(sortOrder);
        // cursor key present in query (even empty string) = opt-in to cursor mode
        const useCursorMode = cursor !== undefined;
        const cursorToken = cursor?.trim() || null;
        if (useCursorMode && sortBy !== 'createdAt') {
            throw new HttpException('cursor pagination only supports sortBy=createdAt', 400);
        }
        const decodedCursor = cursorToken ? this.decodeCreatedAtCursor(cursorToken) : null;

        // Fetch obsolete registration_fee invoice IDs: invoices whose pricing tier's
        // allowed_categories does NOT include the application's current applicationCategory.
        // These arise when a participant switches funding category (self_funded <-> fully_funded).
        // If applicationCategory is null we skip exclusion for that application.
        // One applicant's history keeps superseded invoices and skips the
        // aggregates, so it never needs this program-wide scan.
        const obsoleteRows = isSingleApplication
            ? []
            : await this.readPrisma.$queryRaw<{ id: string }[]>(obsoleteRegistrationFeeInvoiceIdsSql(programId));
        const obsoleteInvoiceIds = obsoleteRows.map((r) => r.id);
        const excludeObsolete: Prisma.ApplicationInvoiceWhereInput = buildExcludeObsoleteWhere(obsoleteInvoiceIds);

        // Single source of truth for the list/export where clause — see
        // invoice-where.builder.ts. Must stay identical to what the export
        // endpoint builds so filtered rows in the table match the exported file.
        const where: Prisma.ApplicationInvoiceWhereInput = buildInvoiceWhere(
            {
                programId,
                applicationId,
                status,
                search,
                paymentMethod,
                tierId,
                feeType,
                applicationStatus,
                followUpStatus,
                payerType,
                currency,
                dateFrom,
                dateTo,
                paidFrom,
                paidTo,
                minAmount,
                maxAmount,
            },
            // One applicant's history must keep an invoice superseded by a
            // category switch: an admin override keeps the paid one on purpose.
            isSingleApplication ? [] : obsoleteInvoiceIds,
        );

        const allowedSortBy: Record<string, Prisma.ApplicationInvoiceOrderByWithRelationInput> = {
            createdAt: { createdAt: sortDirection },
            paidAt: { paidAt: sortDirection },
            amount: { amount: sortDirection },
            updatedAt: { updatedAt: sortDirection },
        };
        const orderBy = useCursorMode
            ? [{ createdAt: sortDirection }, { id: sortDirection }]
            : (allowedSortBy[sortBy] ?? allowedSortBy.createdAt);
        const listWhere = useCursorMode
            ? this.buildCreatedAtCursorWhere(where, decodedCursor, sortDirection)
            : where;
        const catalogPromise = this.getPaymentMethodCatalog();
        const [invoices, total, aggregates, paymentMethodCatalog] = await Promise.all([
            this.readPrisma.applicationInvoice.findMany({
                where: listWhere,
                include: {
                    application: {
                        include: {
                            participant: {
                                include: {
                                    user: {
                                        select: {
                                            id: true,
                                            email: true,
                                            ambassador: { select: { id: true, isActive: true, programId: true } },
                                        },
                                    },
                                },
                            },
                        },
                    },
                    pricingTier: { select: { id: true, name: true, feeType: true, usdPrice: true, idrPrice: true } },
                },
                orderBy,
                ...(useCursorMode ? {} : { skip }),
                take: useCursorMode ? limitNum + 1 : limitNum,
            }),
            this.readPrisma.applicationInvoice.count({ where }),
            isSingleApplication
                ? this.emptyInvoiceListAggregates()
                : this.loadInvoiceListAggregates(programId, where, excludeObsolete, catalogPromise),
            // Independent of the DB fan-out above (hits the payment service over
            // HTTP, not Postgres) — folded into the same Promise.all so it runs
            // concurrently with the reads instead of sequentially after them.
            catalogPromise,
        ]);
        const hasMore = useCursorMode ? invoices.length > limitNum : pageNum * limitNum < total;
        const invoiceWindow = useCursorMode ? invoices.slice(0, limitNum) : invoices;
        await this.enrichInvoicePaymentMethods(invoiceWindow, paymentMethodCatalog);
        const nextCursor = useCursorMode && hasMore
            ? this.encodeCreatedAtCursor({
                id: invoiceWindow[invoiceWindow.length - 1]?.id,
                createdAt: invoiceWindow[invoiceWindow.length - 1]?.createdAt,
            })
            : null;

        return {
            data: invoiceWindow.map((inv) => this.toInvoiceDto(inv)),
            meta: {
                total,
                page: pageNum,
                limit: limitNum,
                totalPages: Math.ceil(total / limitNum),
                mode: useCursorMode ? 'cursor' : 'offset',
                cursor: cursorToken,
                nextCursor,
                hasMore,
            },
            ...aggregates,
        };
    }

    /** Program-wide summary, metrics and filter facets for the payments list page. */
    private async loadInvoiceListAggregates(
        programId: string,
        where: Prisma.ApplicationInvoiceWhereInput,
        excludeObsolete: Prisma.ApplicationInvoiceWhereInput,
        catalogPromise: Promise<Array<{ value: string; label: string }>>,
    ): Promise<InvoiceListAggregates> {
        const summaryWhere: Prisma.ApplicationInvoiceWhereInput = { application: { programId }, ...excludeObsolete };
        // Status filter facet counts must reflect the OTHER active filters
        // (everything except the status filter itself), so each count equals
        // what selecting that status actually yields in the list. Prevents a
        // program-wide count (e.g. "Paid (12)") from disagreeing with the
        // filtered table (e.g. 7 rows).
        const statusFacetWhere: Prisma.ApplicationInvoiceWhereInput = { ...where };
        delete statusFacetWhere.status;

        const [
            summaryRows,
            overallSummaryRows,
            statusFacetRows,
            paidAggregate,
            totalsAggregate,
            tiers,
            paymentMethodOptionsRows,
            currencyOptionsRows,
            applicationStatusRows,
            participantCancelledCount,
            paymentCancelledIssueCount,
            paymentFailedCount,
            manualProofRejectedCount,
            paymentProcessingStuckCount,
            paymentMethodCatalog,
        ] = await Promise.all([
            this.readPrisma.applicationInvoice.groupBy({
                by: ['status'],
                where,
                _count: { id: true },
                _sum: { amount: true },
            }),
            this.readPrisma.applicationInvoice.groupBy({
                by: ['status'],
                where: summaryWhere,
                _count: { id: true },
                _sum: { amount: true },
            }),
            this.readPrisma.applicationInvoice.groupBy({
                by: ['status'],
                where: statusFacetWhere,
                _count: { id: true },
            }),
            this.readPrisma.applicationInvoice.aggregate({
                where: { ...where, status: PaymentStatus.paid },
                _sum: { amount: true },
                _avg: { amount: true },
                _count: { id: true },
            }),
            this.readPrisma.applicationInvoice.aggregate({
                where,
                _sum: { amount: true },
                _count: { id: true },
            }),
            this.readPrisma.programPricingTier.findMany({
                where: { programId, deletedAt: null },
                select: { id: true, name: true, feeType: true },
                orderBy: { name: 'asc' },
            }),
            this.readPrisma.applicationInvoice.groupBy({
                by: ['paymentMethod'],
                where: {
                    application: { programId },
                    paymentMethod: { not: null },
                    ...excludeObsolete,
                },
                _count: { id: true },
            }),
            this.readPrisma.applicationInvoice.groupBy({
                by: ['currency'],
                where: { application: { programId }, ...excludeObsolete },
                _count: { id: true },
            }),
            this.readPrisma.participantApplication.groupBy({
                by: ['status'],
                where: { programId, deletedAt: null },
                _count: { id: true },
            }),
            this.readPrisma.applicationInvoice.count({
                where: {
                    application: { programId },
                    status: PaymentStatus.cancelled,
                    rejectionReason: {
                        equals: PaymentAdminController.PARTICIPANT_CANCELLATION_REASON,
                        mode: 'insensitive',
                    },
                    ...excludeObsolete,
                },
            }),
            this.readPrisma.applicationInvoice.count({
                where: {
                    application: { programId },
                    status: PaymentStatus.cancelled,
                    legacyId: null,
                    NOT: {
                        rejectionReason: {
                            equals: PaymentAdminController.PARTICIPANT_CANCELLATION_REASON,
                            mode: 'insensitive',
                        },
                    },
                    ...excludeObsolete,
                },
            }),
            this.readPrisma.applicationInvoice.count({
                where: {
                    application: { programId },
                    status: PaymentStatus.failed,
                    verifiedBy: null,
                    ...excludeObsolete,
                },
            }),
            this.readPrisma.applicationInvoice.count({
                where: {
                    application: { programId },
                    status: PaymentStatus.failed,
                    verifiedBy: { not: null },
                    ...excludeObsolete,
                },
            }),
            this.readPrisma.applicationInvoice.count({
                where: {
                    application: { programId },
                    status: PaymentStatus.processing,
                    updatedAt: { lt: new Date(Date.now() - STUCK_PROCESSING_THRESHOLD_MS) },
                    ...excludeObsolete,
                },
            }),
            catalogPromise,
        ]);
        // allProblemsCount used to be a 6th DB round trip running an OR across
        // these same 4 buckets (participant-initiated cancellations are
        // deliberately excluded from "problems"). Its 4 branches are mutually
        // exclusive (distinct status, or distinct verifiedBy/cancellation-reason
        // conditions within the same status), so OR-count == sum of the
        // individual counts. Plain JS sum instead of a redundant query.
        const allProblemsCount =
            paymentCancelledIssueCount + paymentFailedCount + manualProofRejectedCount + paymentProcessingStuckCount;
        const summary = this.initInvoiceSummary();
        const overallSummary = this.initInvoiceSummary();
        for (const row of summaryRows) {
            summary[row.status] = { count: row._count.id, amount: Number(row._sum.amount ?? 0) };
        }
        for (const row of overallSummaryRows) {
            overallSummary[row.status] = { count: row._count.id, amount: Number(row._sum.amount ?? 0) };
        }

        const invoiceTotalAmount = Number(totalsAggregate._sum.amount ?? 0);
        const paidAmount = Number(paidAggregate._sum.amount ?? 0);
        const paidCount = paidAggregate._count.id;
        const totalCount = totalsAggregate._count.id;
        const collectionRate = totalCount > 0 ? Number(((paidCount / totalCount) * 100).toFixed(1)) : 0;
        const avgPaidAmount = Number(paidAggregate._avg.amount ?? 0);

        const paymentMethodCounts = paymentMethodOptionsRows.reduce<Map<string, number>>((acc, row) => {
            const normalized = this.normalizePaymentMethod(row.paymentMethod as string | null, paymentMethodCatalog);
            if (!normalized) return acc;
            const existing = acc.get(normalized.value) ?? 0;
            acc.set(normalized.value, existing + row._count.id);
            return acc;
        }, new Map<string, number>());

        const paymentMethodsFilterOptions = paymentMethodCatalog.length > 0
            ? paymentMethodCatalog
                .map((item) => ({
                    value: item.value,
                    label: item.label,
                    count: paymentMethodCounts.get(item.value) ?? 0,
                }))
                .filter((item) => item.count > 0)
            : Array.from(paymentMethodCounts.entries()).map(([value, count]) => ({
                value,
                label: this.humanizeToken(value),
                count,
            }));

        return {
            summary,
            overallSummary,
            metrics: {
                totalInvoices: totalCount,
                totalAmount: invoiceTotalAmount,
                paidAmount,
                outstandingAmount: Math.max(invoiceTotalAmount - paidAmount, 0),
                collectionRate,
                averagePaidAmount: avgPaidAmount,
            },
            filters: {
                tiers: tiers.map((tier) => ({
                    id: tier.id,
                    name: tier.name,
                    feeType: tier.feeType,
                })),
                paymentMethods: paymentMethodsFilterOptions,
                currencies: currencyOptionsRows.map((row) => ({
                    value: row.currency,
                    count: row._count.id,
                })),
                applicationStatuses: applicationStatusRows.map((row) => ({
                    value: row.status,
                    count: row._count.id,
                })),
                invoiceStatuses: statusFacetRows.map((row) => ({
                    value: row.status,
                    count: row._count.id,
                })),
                followUpStatuses: [
                    { value: 'participant_cancelled', count: participantCancelledCount },
                    { value: 'payment_cancelled_issue', count: paymentCancelledIssueCount },
                    { value: 'payment_failed', count: paymentFailedCount },
                    { value: 'manual_proof_rejected', count: manualProofRejectedCount },
                    { value: 'payment_processing_stuck', count: paymentProcessingStuckCount },
                    { value: 'all_problems', count: allProblemsCount },
                ].filter((row) => row.count > 0),
                feeTypes: Array.from(
                    tiers.reduce<Map<string, number>>((acc, tier) => {
                        const existing = acc.get(tier.feeType) ?? 0;
                        acc.set(tier.feeType, existing + 1);
                        return acc;
                    }, new Map<string, number>()),
                ).map(([value, count]) => ({ value, count })),
            },
        };
    }

    /** loadInvoiceListAggregates' shape, all zero / empty: one application's tab only reads the rows. */
    private async emptyInvoiceListAggregates(): Promise<InvoiceListAggregates> {
        return {
            summary: this.initInvoiceSummary(),
            overallSummary: this.initInvoiceSummary(),
            metrics: {
                totalInvoices: 0,
                totalAmount: 0,
                paidAmount: 0,
                outstandingAmount: 0,
                collectionRate: 0,
                averagePaidAmount: 0,
            },
            filters: {
                tiers: [],
                paymentMethods: [],
                currencies: [],
                applicationStatuses: [],
                invoiceStatuses: [],
                followUpStatuses: [],
                feeTypes: [],
            },
        };
    }

    private initInvoiceSummary(): Record<string, { count: number; amount: number }> {
        return {
            paid: { count: 0, amount: 0 },
            unpaid: { count: 0, amount: 0 },
            processing: { count: 0, amount: 0 },
            failed: { count: 0, amount: 0 },
            cancelled: { count: 0, amount: 0 },
            refunded: { count: 0, amount: 0 },
        };
    }

    private isParticipantInitiatedCancellationReason(reason?: string | null): boolean {
        if (!reason) return false;
        return reason.trim().toLowerCase() === PaymentAdminController.PARTICIPANT_CANCELLATION_REASON.toLowerCase();
    }

    private parseSortOrder(sortOrder: string): Prisma.SortOrder {
        return sortOrder?.toLowerCase() === 'asc' ? 'asc' : 'desc';
    }

    private decodeCreatedAtCursor(cursor: string): { id: string; createdAt: Date } {
        try {
            const json = Buffer.from(cursor, 'base64url').toString('utf8');
            const parsed = JSON.parse(json) as { id?: string; createdAt?: string };
            if (!parsed.id || !parsed.createdAt) {
                throw new Error('missing cursor fields');
            }
            if (!INVOICE_ID_RE.test(parsed.id)) {
                throw new Error('invalid cursor id');
            }
            const createdAt = new Date(parsed.createdAt);
            if (Number.isNaN(createdAt.getTime())) {
                throw new Error('invalid cursor createdAt');
            }
            return { id: parsed.id, createdAt };
        } catch {
            throw new HttpException('Invalid cursor', 400);
        }
    }

    private encodeCreatedAtCursor(cursor: { id?: string; createdAt?: Date }): string | null {
        if (!cursor.id || !cursor.createdAt) return null;
        return Buffer.from(
            JSON.stringify({
                id: cursor.id,
                createdAt: cursor.createdAt.toISOString(),
            }),
            'utf8',
        ).toString('base64url');
    }

    private buildCreatedAtCursorWhere(
        baseWhere: Prisma.ApplicationInvoiceWhereInput,
        cursor: { id: string; createdAt: Date } | null,
        sortOrder: Prisma.SortOrder,
    ): Prisma.ApplicationInvoiceWhereInput {
        if (!cursor) return baseWhere;
        const cursorWindow = sortOrder === 'asc'
            ? {
                OR: [
                    { createdAt: { gt: cursor.createdAt } },
                    { createdAt: cursor.createdAt, id: { gt: cursor.id } },
                ],
            }
            : {
                OR: [
                    { createdAt: { lt: cursor.createdAt } },
                    { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                ],
            };
        return {
            AND: [
                baseWhere,
                cursorWindow,
            ],
        };
    }

    @Get('by-country')
    @ApiOperation({ summary: 'Get paid invoices grouped by country, ranked (Admin)' })
    @ApiQuery({ name: 'programId', required: true })
    @ApiResponse({ status: 200, description: 'Paid invoice count and per-currency amount by country, ranked' })
    async getPaymentsByCountry(
        @Query('programId') programId: string,
        @CurrentUser() user?: CurrentUserData,
    ): Promise<PaymentsByCountryResponse> {
        if (!programId) throw new HttpException('programId is required', 400);
        await this.assertCanAccessProgram(user, programId, INVOICE_READ_PERMISSIONS);
        return this.buildPaymentsByCountry(programId);
    }

    // Amounts can't be summed across currencies into one meaningful number
    // (IDR and USD invoices for the same program are real, e.g. legacy pricing
    // tiers), so paidCount (currency-agnostic) is the ranking metric and amounts
    // are broken out per currency for display.
    private async buildPaymentsByCountry(programId: string): Promise<PaymentsByCountryResponse> {
        const rows = await this.readPrisma.$queryRaw<{ country: string | null; currency: string; count: bigint; amount: Prisma.Decimal | null }[]>(
            Prisma.sql`
                SELECT
                    ${Prisma.raw(NATIONALITY_EXPR)} AS country,
                    ai.currency AS currency,
                    COUNT(*)::bigint AS count,
                    SUM(ai.amount) AS amount
                FROM application_invoices ai
                JOIN participant_applications pa ON pa.id = ai.application_id
                JOIN participants p ON p.id = pa.participant_id
                WHERE pa.program_id = ${programId}::uuid
                    AND pa.deleted_at IS NULL
                    AND ai.status = ${PaymentStatus.paid}::"PaymentStatus"
                GROUP BY country, ai.currency
            `,
        );

        // The raw grouping is on free-text country values, so "ID" and "Indonesia"
        // land in separate rows here. Re-aggregate after humanizing (toCountryName)
        // so they merge into one bucket instead of splitting a country's payments.
        const byCountry = new Map<string, { country: string; paidCount: number; amounts: Map<string, number> }>();
        for (const row of rows) {
            const country = row.country ? toCountryName(row.country) : 'Unknown';
            const existing = byCountry.get(country) ?? { country, paidCount: 0, amounts: new Map<string, number>() };
            existing.paidCount += Number(row.count);
            existing.amounts.set(row.currency, (existing.amounts.get(row.currency) ?? 0) + Number(row.amount ?? 0));
            byCountry.set(country, existing);
        }

        const data = Array.from(byCountry.values())
            .map((entry) => ({
                country: entry.country,
                paidCount: entry.paidCount,
                amounts: Array.from(entry.amounts.entries()).map(([currency, amount]) => ({ currency, amount })),
            }))
            .sort((a, b) => b.paidCount - a.paidCount);

        return {
            data,
            totalPaidCount: data.reduce((sum, entry) => sum + entry.paidCount, 0),
            unknownCount: data.find((entry) => entry.country === 'Unknown')?.paidCount ?? 0,
        };
    }

    @Get('invoices/:id')
    @ApiOperation({ summary: 'Get invoice detail (Admin)' })
    async getInvoice(@Param('id') id: string, @CurrentUser() user?: CurrentUserData) {
        // Guard non-UUID ids (e.g. a gateway timestamp passed as :id) so Prisma's
        // uuid cast doesn't throw an unhandled 500 — surface a clean 404 instead.
        if (!this.isValidUUID(id)) throw new HttpException('Invoice not found', 404);
        await this.assertCanAccessInvoices(user, [id], INVOICE_READ_PERMISSIONS);
        // The invoice lookup and the payment-method catalog fetch don't depend
        // on each other, so run them concurrently instead of back-to-back.
        const [invoice, paymentMethodCatalog] = await Promise.all([
            this.prisma.applicationInvoice.findUnique({
                where: { id },
                include: {
                    application: {
                        include: {
                            participant: {
                                include: {
                                    user: {
                                        select: {
                                            id: true,
                                            email: true,
                                            ambassador: { select: { id: true, isActive: true, programId: true } },
                                        },
                                    },
                                },
                            },
                        },
                    },
                    pricingTier: { select: { id: true, name: true, feeType: true, usdPrice: true, idrPrice: true } },
                },
            }),
            this.getPaymentMethodCatalog(),
        ]);

        if (!invoice) throw new HttpException('Invoice not found', 404);

        let transaction: Record<string, unknown> | null = null;
        let transactions: Array<Record<string, unknown>> = [];
        let resolvedMethod = this.normalizePaymentMethod(invoice.paymentMethod, paymentMethodCatalog);

        if (invoice.externalIntentId) {
            try {
                const { data } = await this.paymentServiceClient.get(
                    `/api/v1/payments/${invoice.externalIntentId}`,
                    { headers: this.buildInternalHeaders() },
                );
                transactions = this.extractTransactionsFromPaymentPayload(data, paymentMethodCatalog);
                transaction = this.pickCurrentTransaction(transactions, invoice.externalTransactionId);
                if (!resolvedMethod && transaction) {
                    const extractedFromTxn = this.extractPaymentMethodFromTransaction(transaction);
                    resolvedMethod = this.normalizePaymentMethod(extractedFromTxn, paymentMethodCatalog);
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                this.logger.warn(`Failed to fetch payment intent ${invoice.externalIntentId}: ${message}`);
            }
        }

        if (!transaction && invoice.externalTransactionId) {
            try {
                const { data } = await this.paymentServiceClient.get(
                    `/api/v1/payments/${invoice.externalTransactionId}`,
                    { headers: this.buildInternalHeaders() },
                );
                if (data && typeof data === 'object' && !Array.isArray(data)) {
                    transaction = this.decoratePaymentTransaction(data as Record<string, unknown>, paymentMethodCatalog);
                    if (
                        invoice.externalTransactionId &&
                        !transactions.some((item) =>
                            this.matchesTransaction(item, invoice.externalTransactionId as string),
                        )
                    ) {
                        transactions = [transaction, ...transactions];
                    }
                    if (!resolvedMethod) {
                        const extractedFromTxn = this.extractPaymentMethodFromTransaction(transaction);
                        resolvedMethod = this.normalizePaymentMethod(extractedFromTxn, paymentMethodCatalog);
                    }
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                this.logger.warn(`Failed to fetch transaction ${invoice.externalTransactionId}: ${message}`);
            }
        }

        const enrichedInvoice = {
            ...invoice,
            paymentMethod: resolvedMethod?.label ?? null,
        };

        return { ...this.toInvoiceDto(enrichedInvoice), transaction, transactions };
    }

    @Get('invoices/:id/proof')
    @ApiOperation({ summary: 'Download payment proof file (Admin)' })
    async downloadInvoiceProof(@Param('id') id: string, @Res() res: Response, @CurrentUser() user?: CurrentUserData) {
        if (!this.isValidUUID(id)) throw new HttpException('Invoice not found', 404);
        await this.assertCanAccessInvoices(user, [id], INVOICE_READ_PERMISSIONS);

        const invoice = await this.prisma.applicationInvoice.findUnique({
            where: { id },
            select: {
                id: true,
                externalTransactionId: true,
                externalIntentId: true,
            },
        });

        if (!invoice) throw new NotFoundException('Invoice not found');

        let proofUrl: string | null = null;

        const proofKeys = [
            'proof_file_url', 'proofFileUrl',
            'proof_url', 'proofUrl',
            'payment_proof_url', 'paymentProofUrl',
            'receipt_url', 'receiptUrl',
        ];

        // Try fetching from the linked transaction or intent
        const refIds = [invoice.externalTransactionId, invoice.externalIntentId].filter(Boolean) as string[];
        for (const ref of refIds) {
            if (proofUrl) break;
            try {
                const { data } = await this.paymentServiceClient.get(
                    `/api/v1/payments/${ref}`,
                    { headers: this.buildInternalHeaders() },
                );
                proofUrl = this.findProofUrlInPayload(data, proofKeys);
            } catch (err) {
                this.logger.warn(`Could not fetch payment payload for ${ref}: ${(err as Error).message}`);
            }
        }

        if (!proofUrl) {
            throw new NotFoundException('No payment proof available');
        }

        let upstream: globalThis.Response;
        try {
            upstream = await fetch(proofUrl);
        } catch (err) {
            this.logger.warn(`Failed to fetch proof URL ${proofUrl}: ${(err as Error).message}`);
            throw new NotFoundException('Payment proof file could not be retrieved');
        }

        if (!upstream.ok) {
            throw new NotFoundException('Payment proof file could not be retrieved');
        }

        const contentType = upstream.headers.get('content-type') ?? 'application/octet-stream';
        const urlPath = new URL(proofUrl).pathname;
        const rawName = urlPath.split('/').pop() ?? `payment-proof-${id}`;
        const fileName = rawName || `payment-proof-${id}`;

        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
        // Forward Content-Length when the upstream sent one, so the client gets
        // a download progress bar instead of an unknown-length stream.
        const contentLength = upstream.headers.get('content-length');
        if (contentLength) {
            res.setHeader('Content-Length', contentLength);
        }

        // Stream straight through instead of buffering the whole proof file into
        // memory (audit M153: Buffer.from(await upstream.arrayBuffer())). A
        // proof file can be a multi-MB photo/PDF; buffering the entire thing per
        // concurrent download multiplies with concurrent admin requests, none of
        // which is necessary — Node's fetch() already gives back a streamable
        // Web ReadableStream body.
        if (!upstream.body) {
            // Some responses (e.g. a HEAD-like 204, or a runtime that doesn't
            // populate .body for a given body type) legitimately have none.
            res.end();
            return;
        }
        const upstreamStream = Readable.fromWeb(upstream.body as import('stream/web').ReadableStream);
        upstreamStream.on('error', (err) => {
            this.logger.warn(`Proof stream for invoice ${id} errored mid-transfer: ${err.message}`);
            // Headers are already sent by the time a mid-stream error can happen;
            // destroying the response is the only way left to signal failure to
            // the client rather than silently truncating the download.
            res.destroy(err);
        });
        upstreamStream.pipe(res);
    }

    private findProofUrlInPayload(payload: unknown, keys: string[], depth = 0): string | null {
        if (depth > 6 || payload === null || payload === undefined) return null;
        if (typeof payload === 'string') return null;
        if (Array.isArray(payload)) {
            for (const item of payload) {
                const found = this.findProofUrlInPayload(item, keys, depth + 1);
                if (found) return found;
            }
            return null;
        }
        if (typeof payload !== 'object') return null;
        const record = payload as Record<string, unknown>;
        for (const key of keys) {
            const value = record[key];
            if (typeof value === 'string' && value.trim()) return value.trim();
        }
        // Unwrap common envelope keys first
        const unwrapped = record['data'] ?? record['transaction'] ?? null;
        if (unwrapped) {
            const found = this.findProofUrlInPayload(unwrapped, keys, depth + 1);
            if (found) return found;
        }
        for (const value of Object.values(record)) {
            if (value && typeof value === 'object') {
                const found = this.findProofUrlInPayload(value, keys, depth + 1);
                if (found) return found;
            }
        }
        return null;
    }

    @Post('invoices/:id/verify')
    @AuditTrail({ entityType: 'ApplicationInvoice', action: ChangeType.status_change, bodyFields: ['action', 'reason'] })
    @ApiOperation({ summary: 'Verify manual payment (approve/reject)' })
    async verifyInvoice(
        @Param('id') id: string,
        @Body() body: { action: 'approve' | 'reject'; reason?: string },
            @CurrentUser() user: CurrentUserData,
    ) {
        if (body.action !== 'approve' && body.action !== 'reject') {
            throw new HttpException("Invalid action. Use 'approve' or 'reject'", 400);
        }
        if (body.action === 'reject' && !body.reason?.trim()) {
            throw new HttpException('Reason is required for rejection', 400);
        }
        if (!this.isValidUUID(id)) throw new HttpException('Invoice not found', 404);
        await this.assertCanAccessInvoices(user, [id], PAYMENT_WRITE_PERMISSIONS);

        const invoice = await this.prisma.applicationInvoice.findUnique({
            where: { id },
            select: {
                id: true,
                applicationId: true,
                amount: true,
                currency: true,
                status: true,
                externalTransactionId: true,
                rejectionReason: true,
                application: {
                    select: {
                        id: true,
                        participant: {
                            select: {
                                fullName: true,
                                userId: true,
                                user: { select: { email: true } },
                            },
                        },
                        program: {
                            select: {
                                name: true,
                                contactEmail: true,
                                contactAddress: true,
                                brand: {
                                    select: {
                                        landingUrl: true,
                                        websiteUrl: true,
                                        name: true,
                                        primaryColor: true,
                                        logoUrl: true,
                                        socialMediaLinks: true,
                                        settings: {
                                            select: {
                                                footerNavigation: true,
                                                supportEmail: true,
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                pricingTier: {
                    select: { feeType: true },
                },
            },
        });

        if (!invoice) throw new HttpException('Invoice not found', 404);
        if (!invoice.externalTransactionId) {
            throw new HttpException('No transaction linked to this invoice', 400);
        }
        // Independent of Go's NEEDS_REVIEW guard, which covers the inverse case: a
        // dropped payment.succeeded leaves the invoice 'processing' while the gateway
        // txn is SUCCESS. This covers a locally-settled invoice, where rejecting would
        // flip the application's payment status to failed and email a paying
        // participant that their payment was rejected.
        if (body.action === 'reject' && invoice.status === PaymentStatus.paid) {
            throw new HttpException('Cannot reject an invoice that is already paid', 400);
        }

        try {
            const { data } = await this.paymentServiceClient.post(
                `/api/v1/payments/${invoice.externalTransactionId}/verify`,
                { action: body.action, reason: body.reason ?? '', admin_id: user.userId },
                { headers: this.buildInternalHeaders() },
            );

            // Persist verifier audit trail on the local invoice. Source of truth for
            // who/when/why; the payment service stores the same in PaymentTransaction.
            const now = new Date();

            // Supersede guard: a different invoice already paid this application's
            // column. Shared between the reject and approve branches below since
            // only one of them runs per call.
            const paidSibling = await findPaidSiblingInvoice(
                this.prisma,
                invoice.applicationId,
                invoice.pricingTier?.feeType,
                invoice.id,
            );
            if (paidSibling) {
                this.logger.warn(
                    `verifyInvoice: invoice ${id} superseded by paid invoice ${paidSibling.id} - skipping application column overwrite`,
                );
            }

            if (body.action === 'reject') {
                const paymentStatusPatch =
                    invoice.pricingTier?.feeType === 'registration_fee'
                        ? { registrationPaymentStatus: PaymentStatus.failed }
                        : { programPaymentStatus: PaymentStatus.failed };

                await this.prisma.$transaction([
                    this.prisma.applicationInvoice.update({
                        where: { id },
                        data: {
                            status: PaymentStatus.failed,
                            paidAt: null,
                            verifiedBy: user.userId,
                            verifiedAt: now,
                            rejectionReason: body.reason ?? null,
                        },
                    }),
                    ...(paidSibling
                        ? []
                        : [
                              this.prisma.participantApplication.update({
                                  where: { id: invoice.application.id },
                                  data: paymentStatusPatch,
                              }),
                          ]),
                ]);
            } else {
                // Manual approval settles the transaction at the gateway synchronously
                // (Go /verify returns intent_status=SUCCEEDED + transaction_status=SUCCESS).
                // Settle the invoice to paid in the same request instead of waiting for
                // the async payment.succeeded event, which can be dropped and leave the
                // invoice stuck in 'processing'.
                const verifyData = (data as { data?: { intent_status?: string; transaction_status?: string } })?.data;
                const settled =
                    String(verifyData?.intent_status ?? '').toUpperCase() === 'SUCCEEDED'
                    || String(verifyData?.transaction_status ?? '').toUpperCase() === 'SUCCESS';

                if (settled) {
                    const appPaymentPatch: Prisma.ParticipantApplicationUpdateInput =
                        invoice.pricingTier?.feeType === 'registration_fee'
                            ? { registrationPaymentStatus: PaymentStatus.paid }
                            : { programPaymentStatus: PaymentStatus.paid };
                    // Paid direction: a paid sibling means this invoice genuinely
                    // settled at the gateway, so it still gets marked paid here -
                    // but the application column is already correctly covered by
                    // the sibling, so skip that write and flag this invoice for
                    // refund review instead (only if it doesn't already carry a
                    // reason).
                    await this.prisma.$transaction([
                        this.prisma.applicationInvoice.update({
                            where: { id },
                            data: {
                                status: PaymentStatus.paid,
                                paidAt: now,
                                verifiedBy: user.userId,
                                verifiedAt: now,
                                rejectionReason: paidSibling
                                    ? (invoice.rejectionReason ?? supersededByPaidInvoiceReason(paidSibling.id))
                                    : null,
                            },
                        }),
                        ...(paidSibling
                            ? []
                            : [
                                  this.prisma.participantApplication.update({
                                      where: { id: invoice.application.id },
                                      data: appPaymentPatch,
                                  }),
                              ]),
                    ]);
                } else {
                    await this.prisma.applicationInvoice.update({
                        where: { id },
                        data: {
                            verifiedBy: user.userId,
                            verifiedAt: now,
                            rejectionReason: null,
                        },
                    });
                }
            }

            const participantUserId = invoice.application?.participant?.userId;
            if (participantUserId) {
                await this.cacheService.invalidateInvoiceCache(id, participantUserId);
            }

            // Notify participant when admin rejects the payment so they know to
            // resubmit with the admin-provided reason. Suppressed when superseded -
            // the application's payment status was left untouched (a paid sibling
            // already covers it), so telling the participant their payment was
            // rejected would be misleading.
            if (body.action === 'reject' && !paidSibling) {
                const email = invoice.application?.participant?.user?.email;
                if (email) {
                    const rawBrand = invoice.application?.program?.brand ?? null;
                    const rawProgram = invoice.application?.program ?? null;
                    const paymentsPageUrl = this.buildParticipantPaymentsUrl(rawBrand);
                    if (!paymentsPageUrl) {
                        this.logger.warn(
                            `payment.rejected for invoice ${id} has no paymentsPageUrl: brand.landingUrl/websiteUrl unset`,
                        );
                    }
                    const brandPayload = rawBrand
                        ? {
                            name: rawBrand.name,
                            primaryColor: rawBrand.primaryColor,
                            logoUrl: rawBrand.logoUrl,
                            websiteUrl: rawBrand.websiteUrl,
                            contactEmail: rawProgram?.contactEmail ?? null,
                            contactAddress: rawProgram?.contactAddress ?? null,
                            socialMediaLinks: rawBrand.socialMediaLinks,
                            settings: rawBrand.settings
                                ? {
                                    footerNavigation: rawBrand.settings.footerNavigation,
                                    supportEmail: rawBrand.settings.supportEmail,
                                }
                                : null,
                        }
                        : null;
                    try {
                        await this.rabbitmqProducer.emit('payment.rejected', {
                            email,
                            customer_name: invoice.application?.participant?.fullName ?? 'Participant',
                            amount: Number(invoice.amount),
                            currency: invoice.currency,
                            order_id: invoice.id,
                            program: rawProgram?.name ?? null,
                            reason: body.reason?.trim() || 'No reason provided',
                            paymentsPageUrl,
                            brand: brandPayload,
                            metadata: {
                                application_id: invoice.applicationId,
                                invoice_id: invoice.id,
                                verified_by: user.userId,
                                verified_at: now.toISOString(),
                            },
                        });
                    } catch (emitError) {
                        const message = emitError instanceof Error ? emitError.message : String(emitError);
                        this.logger.error(
                            `Failed to publish payment.rejected for invoice ${id}: ${message}`,
                        );
                        // Do not fail the verify request just because notification dispatch hiccuped.
                    }
                } else {
                    this.logger.warn(
                        `Skipping payment.rejected notification for invoice ${id}: participant email not found`,
                    );
                }
            }

            return data;
        } catch (error) {
            this.handleError(error);
        }
    }

    // Resolve the participant payments URL from the brand the invoice belongs to.
    // landingUrl is canonical; websiteUrl is a fallback for brands that haven't
    // configured one yet. Returns empty when neither is set so the notification
    // template can render without a CTA rather than linking to nowhere.
    private buildParticipantPaymentsUrl(
        brand: { landingUrl?: string | null; websiteUrl?: string | null } | null | undefined,
    ): string {
        return buildParticipantPaymentsDashboardUrl(brand);
    }

    // Manual-transfer detection for invoice.paymentMethod, the API-side field
    // populated from Go's payment_method_id (see PaymentEventsController /
    // ConfirmPortalPaymentHandler). This gates the void settled-block bypass, so it
    @Post('notify-payment-issue')
    @ApiOperation({ summary: 'Notify participants of a payment issue with alternative payment methods (Admin)' })
    @ApiBody({ type: NotifyPaymentIssueDto })
    async notifyPaymentIssue(
        @Body() body: NotifyPaymentIssueDto,
        @CurrentUser() user: CurrentUserData,
    ): Promise<{ sent: number; skipped: { invoiceId: string; reason: string }[] }> {
        await this.assertCanAccessInvoices(user, body.invoiceIds, PARTICIPANT_PAYMENT_SUPPORT_PERMISSIONS);
        const invoices = await this.prisma.applicationInvoice.findMany({
            where: { id: { in: body.invoiceIds } },
            select: {
                id: true,
                applicationId: true,
                amount: true,
                currency: true,
                pricingTier: { select: { feeType: true } },
                application: {
                    select: {
                        id: true,
                        participant: {
                            select: {
                                fullName: true,
                                userId: true,
                                user: { select: { email: true } },
                            },
                        },
                        program: {
                            select: {
                                id: true,
                                name: true,
                                contactEmail: true,
                                contactAddress: true,
                                brand: {
                                    select: {
                                        id: true,
                                        landingUrl: true,
                                        websiteUrl: true,
                                        name: true,
                                        primaryColor: true,
                                        logoUrl: true,
                                        socialMediaLinks: true,
                                        settings: {
                                            select: {
                                                footerNavigation: true,
                                                supportEmail: true,
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        });

        const invoiceById = new Map(invoices.map((invoice) => [invoice.id, invoice]));
        const skipped: { invoiceId: string; reason: string }[] = [];
        let sent = 0;
        const triggeredAt = new Date().toISOString();

        // One invoice's publish: pure per-item work, no shared mutable state
        // touched inside it, so it's safe to run many of these concurrently
        // within a chunk (see the chunked loop below).
        const notifyOne = async (invoiceId: string): Promise<void> => {
            const invoice = invoiceById.get(invoiceId);
            if (!invoice) {
                skipped.push({ invoiceId, reason: 'invoice_not_found' });
                return;
            }

            const email = invoice.application?.participant?.user?.email;
            if (!email) {
                skipped.push({ invoiceId, reason: 'missing_email' });
                return;
            }

            const rawBrand = invoice.application?.program?.brand ?? null;
            const rawProgram = invoice.application?.program ?? null;
            const paymentsPageUrl = this.buildParticipantPaymentsUrl(rawBrand);
            if (!paymentsPageUrl) {
                this.logger.warn(
                    `payment.issue_alternative for invoice ${invoiceId} has no paymentsPageUrl: brand.landingUrl/websiteUrl unset`,
                );
            }
            const brandPayload = rawBrand
                ? {
                    name: rawBrand.name,
                    primaryColor: rawBrand.primaryColor,
                    logoUrl: rawBrand.logoUrl,
                    websiteUrl: rawBrand.websiteUrl,
                    contactEmail: rawProgram?.contactEmail ?? null,
                    contactAddress: rawProgram?.contactAddress ?? null,
                    socialMediaLinks: rawBrand.socialMediaLinks,
                    settings: rawBrand.settings
                        ? {
                            footerNavigation: rawBrand.settings.footerNavigation,
                            supportEmail: rawBrand.settings.supportEmail,
                        }
                        : null,
                }
                : null;

            try {
                await this.rabbitmqProducer.emit('payment.issue_alternative', {
                    email,
                    customer_name: invoice.application?.participant?.fullName ?? 'Participant',
                    amount: Number(invoice.amount),
                    currency: invoice.currency,
                    order_id: invoice.id,
                    program: invoice.application?.program?.name ?? null,
                    paymentsPageUrl,
                    brand: brandPayload,
                    brandId: rawBrand?.id ?? null,
                    programId: invoice.application?.program?.id ?? null,
                    feeType: invoice.pricingTier?.feeType,
                    metadata: {
                        application_id: invoice.applicationId,
                        invoice_id: invoice.id,
                        triggered_by: user.userId,
                        triggered_at: triggeredAt,
                    },
                });
                sent += 1;
            } catch (emitError) {
                const message = emitError instanceof Error ? emitError.message : String(emitError);
                this.logger.error(
                    `Failed to publish payment.issue_alternative for invoice ${invoiceId}: ${message}`,
                );
                skipped.push({ invoiceId, reason: 'emit_failed' });
            }
        };

        // Chunked, not sequential and not unbounded (audit M154). One await per
        // invoice in a plain for-of loop meant up to 500 sequential confirm-channel
        // round trips end-to-end for a single admin action. Firing all 500 publishes
        // at once would trade that for the opposite bug (the M38 pattern, reversed):
        // unbounded concurrency against one RabbitMQ channel/connection. Chunking to
        // NOTIFY_PAYMENT_ISSUE_BATCH_SIZE concurrent publishes per batch, batches run
        // one after another, bounds the in-flight publish count while still cutting
        // wall-clock time roughly by that factor. Promise.allSettled per chunk so one
        // invoice's publish failure doesn't stop the rest of its chunk.
        for (let offset = 0; offset < body.invoiceIds.length; offset += NOTIFY_PAYMENT_ISSUE_BATCH_SIZE) {
            const chunk = body.invoiceIds.slice(offset, offset + NOTIFY_PAYMENT_ISSUE_BATCH_SIZE);
            await Promise.allSettled(chunk.map((invoiceId) => notifyOne(invoiceId)));
        }

        return { sent, skipped };
    }

    @Post('resend-receipt')
    @ApiOperation({ summary: 'Send (or resend) the receipt PDF email for a paid invoice (Admin)' })
    @ApiBody({ type: ResendReceiptDto })
    async resendReceipt(
        @Body() body: ResendReceiptDto,
        @CurrentUser() user: CurrentUserData,
    ): Promise<{ sent: boolean; email: string }> {
        await this.assertCanAccessInvoices(user, [body.invoiceId], PARTICIPANT_PAYMENT_SUPPORT_PERMISSIONS);
        const invoice = await this.prisma.applicationInvoice.findUnique({
            where: { id: body.invoiceId },
            select: {
                id: true,
                applicationId: true,
                amount: true,
                currency: true,
                status: true,
                externalTransactionId: true,
                pricingTier: { select: { name: true } },
                application: {
                    select: {
                        id: true,
                        participant: {
                            select: {
                                fullName: true,
                                userId: true,
                                user: { select: { email: true } },
                            },
                        },
                        program: {
                            select: {
                                id: true,
                                name: true,
                                contactEmail: true,
                                contactPhone: true,
                                contactAddress: true,
                                brand: {
                                    select: {
                                        id: true,
                                        landingUrl: true,
                                        websiteUrl: true,
                                        name: true,
                                        primaryColor: true,
                                        logoUrl: true,
                                    },
                                },
                            },
                        },
                    },
                },
            },
        });

        if (!invoice) {
            throw new NotFoundException('Invoice not found');
        }

        if (invoice.status !== PaymentStatus.paid) {
            throw new BadRequestException('Cannot send a receipt for an invoice that has not been paid');
        }

        const email = invoice.application?.participant?.user?.email;
        if (!email) {
            throw new BadRequestException('Cannot send a receipt: participant has no email on file');
        }

        const rawBrand = invoice.application?.program?.brand ?? null;
        const rawProgram = invoice.application?.program ?? null;
        const brandPayload = rawBrand
            ? {
                name: rawBrand.name,
                logoUrl: rawBrand.logoUrl,
                primaryColor: rawBrand.primaryColor,
                contactEmail: rawProgram?.contactEmail ?? null,
                contactPhone: rawProgram?.contactPhone ?? null,
                contactAddress: rawProgram?.contactAddress ?? null,
                websiteUrl: rawBrand.websiteUrl,
            }
            : null;

        const description = invoice.pricingTier?.name
            ? `Payment for ${invoice.pricingTier.name}`
            : 'Payment for services';

        try {
            // Money truth is invoice.currency/amount, not amount_usd/amount_idr —
            // those are FX-snapshot equivalents, not the ledger amount actually
            // charged. See ybb-receipt-invoice-pipeline memory note.
            await this.rabbitmqProducer.emit('notification.receipt_requested', {
                email,
                customer_name: invoice.application?.participant?.fullName || 'Customer',
                amount: Number(invoice.amount),
                currency: invoice.currency || 'IDR',
                order_id: invoice.id,
                payment_id: invoice.externalTransactionId || invoice.id,
                program: invoice.application?.program?.name ?? null,
                programId: invoice.application?.program?.id ?? null,
                brandId: rawBrand?.id ?? null,
                invoice_url: buildParticipantInvoiceUrl(rawBrand, invoice.id),
                metadata: {
                    description,
                    invoice_id: invoice.id,
                    application_id: invoice.applicationId,
                    triggered_by: user.userId,
                    triggered_at: new Date().toISOString(),
                },
                brand: brandPayload,
            });
        } catch (emitError) {
            const message = emitError instanceof Error ? emitError.message : String(emitError);
            this.logger.error(`Failed to publish notification.receipt_requested for invoice ${body.invoiceId}: ${message}`);
            throw new HttpException('Failed to queue receipt email', 502);
        }

        return { sent: true, email };
    }

    @Patch('invoices/:id/status')
    @AuditTrail({ entityType: 'ApplicationInvoice', action: ChangeType.status_change, bodyFields: ['status', 'reason', 'manualOverride', 'overrideReason'] })
    @ApiOperation({ summary: 'Update invoice status (manual transfer/admin override)' })
    async updateInvoiceStatus(
        @Param('id') id: string,
        @Body() body: {
            status: PaymentStatus;
            reason?: string;
            /** Required when marking an invoice paid with no linked payment transaction. */
            manualOverride?: boolean;
            /** Human-readable justification — required alongside manualOverride. */
            overrideReason?: string;
        },
        @CurrentUser() user: CurrentUserData,
    ) {
        if (!Object.values(PaymentStatus).includes(body.status)) {
            throw new HttpException('Invalid payment status', 400);
        }
        if (!this.isValidUUID(id)) throw new HttpException('Invoice not found', 404);
        await this.assertCanAccessInvoices(user, [id], PAYMENT_WRITE_PERMISSIONS);

        const invoice = await this.prisma.applicationInvoice.findUnique({
            where: { id },
            include: {
                pricingTier: { select: { feeType: true } },
                application: {
                    select: {
                        id: true,
                        participant: { select: { userId: true } },
                    },
                },
            },
        });

        if (!invoice) {
            throw new HttpException('Invoice not found', 404);
        }

        // Guard: if marking as paid, require that a successful real payment transaction
        // is linked. Merely having an externalTransactionId / externalIntentId is
        // insufficient — a FAILED, CANCELLED, UNPAID, or still-PROCESSING (stalled,
        // no completion webhook) transaction can also leave those IDs populated.
        // A "real payment" requires IDs AND that the invoice is already in a confirmed
        // paid/refunded state; any non-confirmed state means the linked transaction
        // has not successfully settled.
        // When no real payment is confirmed, require manualOverride + overrideReason.
        // NOTE: a dedicated audit column for the override reason is recommended but
        // not yet added to the schema; the reason is durably logged here until then.
        if (body.status === PaymentStatus.paid) {
            const hasExternalIds =
                (invoice.externalTransactionId != null && invoice.externalTransactionId.trim().length > 0)
                || (invoice.externalIntentId != null && invoice.externalIntentId.trim().length > 0);

            // A confirmed payment = the invoice is already settled locally
            // (paid/refunded), OR the gateway itself reports the linked intent/txn
            // as settled (SUCCEEDED/SUCCESS). The gateway check repairs the common
            // drift case: a real payment that succeeded at the gateway but whose
            // payment.succeeded event never reached us, leaving the invoice stuck in
            // 'processing'. Without it an admin could never confirm a genuinely paid
            // invoice from the UI (its local status is never yet 'paid').
            const isLocallySettled =
                invoice.status === PaymentStatus.paid
                || invoice.status === PaymentStatus.refunded;

            const hasRealPayment =
                hasExternalIds && (isLocallySettled || (await this.isGatewaySettled(invoice)));

            if (!hasRealPayment) {
                const overrideReason = body.overrideReason?.trim() ?? '';
                if (body.manualOverride !== true || overrideReason.length === 0) {
                    // Admin-facing copy: describes the situation, not the API contract.
                    // The dashboard keys off errorCode to open its confirm-and-justify
                    // flow, so this text never has to name request parameters.
                    const reason = !hasExternalIds
                        ? 'This invoice has no linked payment transaction.'
                        : 'The linked payment transaction has not settled successfully.';
                    throw new BadRequestException({
                        message:
                            reason
                            + ' Marking it paid records a payment the gateway never captured,'
                            + ' so it needs to be confirmed with a written justification.',
                        errorCode: 'MANUAL_OVERRIDE_REQUIRED',
                    });
                }
                this.logger.warn(
                    `Manual payment override applied — admin: ${user.userId}, `
                    + `invoice: ${id}, application: ${invoice.application.id}, `
                    + `invoiceStatus: ${invoice.status}, `
                    + `reason: "${overrideReason}"`,
                );
            }
        }

        // Cascade-void guard: this admin endpoint is a second, independent writer
        // (alongside the payment.cancelled handler and the portal self-cancel
        // handler) that can move an invoice to a terminal non-paid state. Without
        // this, admin-driven cancelled/failed/refunded transitions leave the
        // Go-side transaction orphaned in whatever state it was last in.
        const isTerminalNonPaid =
            body.status === PaymentStatus.cancelled
            || body.status === PaymentStatus.failed
            || body.status === PaymentStatus.refunded;

        if (isTerminalNonPaid && invoice.externalTransactionId) {
            // A manual bank-transfer invoice has no real gateway capture — its
            // prior 'paid' status only reflects an earlier admin /verify approval,
            // not a live charge. Tell voidTransaction so it can bypass the
            // "never void a settled transaction" guard specifically for this
            // invoice, while that guard stays fully intact for a real gateway
            // SUCCESS transaction (see isManualPaymentMethod).
            const isManual = isManualPaymentMethod(invoice.paymentMethod);
            const voidResult = await this.paymentGatewayClient.voidTransaction(
                invoice.externalTransactionId,
                invoice.id,
                body.reason?.trim() || `Invoice marked ${body.status} by admin`,
                isManual,
            );
            if (voidResult.outcome === 'danger_settled') {
                // voidResult.detail is raw gateway text — useful in the log, noise
                // (or worse, leaked internals) in an admin toast.
                this.logger.error(
                    `Refused to mark invoice ${id} ${body.status}: gateway reports the linked `
                    + `transaction ${invoice.externalTransactionId} already succeeded. `
                    + `Gateway detail: ${voidResult.detail}`,
                );
                throw new BadRequestException({
                    message:
                        `Cannot mark this invoice ${body.status}: the payment has already succeeded`
                        + ' at the payment gateway. Refund it instead of changing the status.',
                    errorCode: 'TRANSACTION_ALREADY_SETTLED',
                });
            }
            if (voidResult.outcome === 'needs_review') {
                throw new BadRequestException(
                    'This invoice has a manual payment awaiting review — approve or reject it via the verify action instead of changing the status directly.',
                );
            }
            // Fail closed: this is a synchronous, user-facing admin action. If we
            // can't verify the gateway's status, proceeding could mark the invoice
            // cancelled/failed/refunded while its transaction just settled to
            // SUCCESS at the gateway (terminal-invoice-but-paid). Failing closed
            // lets the admin simply retry instead of risking that danger case.
            if (voidResult.outcome === 'error') {
                throw new BadRequestException(
                    'Could not verify the payment status right now. Please try again in a moment.',
                );
            }
        }

        const trimmedReason = body.reason?.trim() ?? '';
        const now = new Date();

        // Supersede guard: a different invoice already paid this application's
        // column. Applies regardless of the target status - paid direction
        // (body.status === paid) still writes this invoice's own status but skips
        // the application column and flags this invoice for refund review; every
        // other target status is the non-paid direction, which also skips the
        // application column but leaves this invoice's own status/reason exactly
        // as the admin requested.
        const paidSibling = await findPaidSiblingInvoice(
            this.prisma,
            invoice.applicationId,
            invoice.pricingTier?.feeType,
            invoice.id,
        );
        if (paidSibling) {
            this.logger.warn(
                `updateInvoiceStatus: invoice ${id} superseded by paid invoice ${paidSibling.id} - skipping application column overwrite`,
            );
        }

        // Audit fields: capture who/when on every admin-driven status change, plus
        // the rejection reason when failing/cancelling so the participant gets context.
        const isVerifierAuditableStatus =
            body.status === PaymentStatus.paid
            || body.status === PaymentStatus.failed
            || body.status === PaymentStatus.cancelled;

        const auditPatch: Pick<Prisma.ApplicationInvoiceUpdateInput, 'verifiedBy' | 'verifiedAt' | 'rejectionReason'> =
            isVerifierAuditableStatus
                ? {
                    verifiedBy: user.userId,
                    verifiedAt: now,
                    rejectionReason:
                        body.status === PaymentStatus.paid
                            ? (paidSibling ? (invoice.rejectionReason ?? supersededByPaidInvoiceReason(paidSibling.id)) : null)
                            : (trimmedReason.length > 0 ? trimmedReason : null),
                }
                : {};

        const updatePayload: Prisma.ApplicationInvoiceUpdateInput = {
            status: body.status,
            paidAt: body.status === PaymentStatus.paid ? (invoice.paidAt ?? now) : null,
            ...auditPatch,
        };

        const isRegistrationFee = invoice.pricingTier.feeType === 'registration_fee';
        const appPaymentPatch: Prisma.ParticipantApplicationUpdateInput = isRegistrationFee
            ? { registrationPaymentStatus: body.status }
            : { programPaymentStatus: body.status };

        // Include shape for the post-write refetch below — kept as one constant
        // so the compare-and-set write and the read that follows it can't drift
        // apart into two different invoice shapes.
        const invoiceInclude = {
            application: {
                include: {
                    participant: {
                        include: {
                            user: {
                                select: {
                                    id: true,
                                    email: true,
                                    ambassador: { select: { id: true, isActive: true, programId: true } },
                                },
                            },
                        },
                    },
                    // Brand needed to build the receipt email's invoice/payments
                    // links and letterhead when this update transitions to paid —
                    // see the notification.payment_succeeded emit below.
                    program: { include: { brand: { include: { settings: true } } } },
                },
            },
            pricingTier: { select: { id: true, name: true, feeType: true, usdPrice: true, idrPrice: true } },
        } satisfies Prisma.ApplicationInvoiceInclude;

        // Compare-and-set: `invoice.status` above is a read from BEFORE the
        // gateway void call and the paidSibling lookup, both of which are
        // awaited network/DB round-trips. A concurrent payment.succeeded event
        // (or a second admin tab) can settle this invoice in that window; an
        // unconditional write here would silently clobber whatever that
        // concurrent writer just set — the M160 bug. Guarding the update on the
        // status this request actually observed turns that into a detectable
        // no-op instead. This does not touch which states are terminal or the
        // manual-transfer void guard above — only the write itself becomes
        // conditional. Array-form $transaction can't do this: updateMany's
        // `count` is only known after the whole array has already committed, so
        // the interactive callback form is required to check it before deciding
        // whether to also write participantApplication in the same transaction.
        const updatedInvoice = await this.prisma.$transaction(async (tx) => {
            const invoiceUpdateResult = await tx.applicationInvoice.updateMany({
                where: { id, status: invoice.status },
                data: updatePayload,
            });

            if (invoiceUpdateResult.count === 0) {
                return null;
            }

            if (!paidSibling) {
                await tx.participantApplication.update({
                    where: { id: invoice.application.id },
                    data: appPaymentPatch,
                });
            }

            return tx.applicationInvoice.findUnique({ where: { id }, include: invoiceInclude });
        });

        if (!updatedInvoice) {
            throw new HttpException(
                {
                    message:
                        'This invoice was changed by another process just now (e.g. a payment just settled).'
                        + ' Refresh and try again.',
                    errorCode: 'INVOICE_STATUS_CHANGED',
                },
                409,
            );
        }

        const participantUserId = invoice.application?.participant?.userId;
        if (participantUserId) {
            await this.cacheService.invalidateInvoiceCache(id, participantUserId);
        }

        // Fire the receipt email on a genuine non-paid -> paid transition only.
        // priorStatus was captured on `invoice` before this method's own update
        // above, so this guards against paid->paid no-ops, non-paid->non-paid
        // transitions, and paid->non-paid (the Change 2 reversal path, which
        // never reaches PaymentStatus.paid here).
        const priorStatus = invoice.status;
        if (priorStatus !== PaymentStatus.paid && body.status === PaymentStatus.paid && !paidSibling) {
            try {
                const email = updatedInvoice.application?.participant?.user?.email;
                if (!email) {
                    this.logger.warn(`receipt email skipped: no participant email for invoice ${id}`);
                } else {
                    const rawBrand = updatedInvoice.application?.program?.brand ?? null;
                    const rawProgram = updatedInvoice.application?.program ?? null;
                    const brandPayload = rawBrand
                        ? {
                            name: rawBrand.name,
                            primaryColor: rawBrand.primaryColor,
                            logoUrl: rawBrand.logoUrl,
                            websiteUrl: rawBrand.websiteUrl,
                            contactEmail: rawProgram?.contactEmail ?? null,
                            contactAddress: rawProgram?.contactAddress ?? null,
                            socialMediaLinks: rawBrand.socialMediaLinks,
                            settings: rawBrand.settings
                                ? {
                                    footerNavigation: rawBrand.settings.footerNavigation,
                                    supportEmail: rawBrand.settings.supportEmail,
                                }
                                : null,
                        }
                        : null;

                    // Dedupe rationale: payment_id = externalTransactionId||invoice.id is
                    // the same key the Go /verify path uses when it republishes
                    // payment.succeeded for a NEEDS_REVIEW manual txn (see
                    // payment-events.controller.ts handlePaymentSucceeded) — both events
                    // land on the same notification-service Redis dedupe key
                    // (notification-idempotency.service.ts buildDedupeKey falls back
                    // payment_id -> order_id), so only one receipt actually sends even
                    // when both paths fire for the same approval. The priorStatus guard
                    // above additionally prevents a duplicate send when Redis dedupe is
                    // down (fail-open) or on a redundant re-PATCH-to-paid call.
                    await this.rabbitmqProducer.emit('notification.payment_succeeded', {
                        email,
                        customer_name: updatedInvoice.application?.participant?.fullName || 'Customer',
                        amount: Number(updatedInvoice.amount),
                        currency: updatedInvoice.currency || 'IDR',
                        order_id: updatedInvoice.id,
                        payment_id: updatedInvoice.externalTransactionId || updatedInvoice.id,
                        program: rawProgram?.name ?? null,
                        description: updatedInvoice.pricingTier?.name
                            ? `Payment for ${updatedInvoice.pricingTier.name}`
                            : 'Payment for services',
                        invoice_url: buildParticipantInvoiceUrl(rawBrand, updatedInvoice.id),
                        payments_page_url: buildParticipantPaymentsDashboardUrl(rawBrand),
                        metadata: {
                            invoice_id: updatedInvoice.id,
                            application_id: updatedInvoice.applicationId,
                        },
                        brand: brandPayload,
                    });
                }
            } catch (emitError) {
                const message = emitError instanceof Error ? emitError.message : String(emitError);
                this.logger.warn(`Failed to publish notification.payment_succeeded for invoice ${id}: ${message}`);
            }
        }

        // Keep payment service in sync for manual verification flows where possible.
        if (invoice.externalTransactionId && (body.status === PaymentStatus.paid || body.status === PaymentStatus.failed)) {
            try {
                await this.paymentServiceClient.post(
                    `/api/v1/payments/${invoice.externalTransactionId}/verify`,
                    {
                        action: body.status === PaymentStatus.paid ? 'approve' : 'reject',
                        reason: body.reason ?? '',
                    },
                    { headers: this.buildInternalHeaders() },
                );
            } catch (error) {
                this.logger.warn(`Could not sync payment status to payment service for invoice ${id}: ${(error as Error).message}`);
            }
        }

        return this.toInvoiceDto(updatedInvoice);
    }

    // ─── Payment Method Endpoints ─────────────────────────────────────────────────

    @Get('methods')
    @ApiOperation({ summary: 'List payment methods (Admin)' })
    @ApiQuery({ name: 'is_active', required: false, type: Boolean })
    @ApiResponse({ status: 200, description: 'List of payment methods' })
    async listMethods(@Query() query: Record<string, string>) {
        try {
            const queryParams = JSON.stringify(query);
            const cacheKey = CACHE_KEYS.PAYMENT_METHODS(queryParams);

            const cached = await this.cacheService.get(cacheKey);
            if (cached) return cached;

            const { data } = await this.paymentServiceClient.get('/api/v1/payment-methods', {
                params: query,
                headers: this.buildInternalHeaders(),
            });

            await this.cacheService.set(cacheKey, data, CACHE_TTL.MEDIUM);

            return data;
        } catch (error) {
            this.handleError(error);
        }
    }

    @Post('methods')
    @AuditTrail({ entityType: 'PaymentMethod', action: ChangeType.create })
    @ApiOperation({ summary: 'Create payment method' })
    @ApiBody({ type: CreatePaymentMethodDto })
    @ApiResponse({ status: 201, description: 'Payment method created' })
    async createMethod(@Body() body: CreatePaymentMethodDto, @CurrentUser() user: CurrentUserData) {
        await this.assertPlatformScope(user);
        try {
            if (body.icon) {
                body.icon = await this.resolveIconUrl(body.icon, user);
            }

            this.logger.log(`Creating payment method with icon: ${body.icon}`);

            const { data } = await this.paymentServiceClient.post('/api/v1/payment-methods', body, {
                headers: this.buildInternalHeaders(),
            });

            await this.cacheService.invalidateByPattern('payment:methods:*');
            await this.cacheService.invalidateByPattern('landing:home:*');

            return data;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const stack = error instanceof Error ? error.stack : undefined;
            this.logger.error(`Create method failed: ${message}`, stack);
            this.handleError(error);
        }
    }

    @Get('methods/:id/usage')
    @ApiOperation({ summary: 'How many programs use this shared payment method' })
    @ApiResponse({ status: 200, description: 'Enabled and inheriting program counts' })
    async getMethodUsage(@Param('id') id: string) {
        try {
            const { data } = await this.paymentServiceClient.get(`/api/v1/payment-methods/${id}/usage`, {
                headers: this.buildInternalHeaders(),
            });
            return data;
        } catch (error) {
            this.handleError(error);
        }
    }

    @Get('methods/:id')
    @ApiOperation({ summary: 'Get payment method detail' })
    @ApiResponse({ status: 200, description: 'Payment method detail' })
    async getMethod(@Param('id') id: string) {
        try {
            const { data } = await this.paymentServiceClient.get(`/api/v1/payment-methods/${id}`, {
                headers: this.buildInternalHeaders(),
            });
            return data;
        } catch (error) {
            this.handleError(error);
        }
    }

    @Put('methods/:id')
    @AuditTrail({ entityType: 'PaymentMethod', action: ChangeType.update })
    @ApiOperation({ summary: 'Update payment method' })
    @ApiBody({ type: UpdatePaymentMethodDto })
    @ApiResponse({ status: 200, description: 'Payment method updated' })
    async updateMethod(@Param('id') id: string, @Body() body: UpdatePaymentMethodDto, @CurrentUser() user: CurrentUserData) {
        await this.assertPlatformScope(user);
        try {
            if (body.icon) {
                body.icon = await this.resolveIconUrl(body.icon, user);
            }

            const { data } = await this.paymentServiceClient.put(`/api/v1/payment-methods/${id}`, body, {
                headers: this.buildInternalHeaders(),
            });

            await this.cacheService.invalidateByPattern('payment:methods:*');
            await this.cacheService.invalidateByPattern('landing:home:*');

            return data;
        } catch (error) {
            this.handleError(error);
        }
    }

    @Delete('methods/:id')
    @AuditTrail({ entityType: 'PaymentMethod', action: ChangeType.delete })
    @ApiOperation({ summary: 'Delete payment method' })
    @ApiResponse({ status: 200, description: 'Payment method deleted' })
    async deleteMethod(@Param('id') id: string, @CurrentUser() user?: CurrentUserData) {
        await this.assertPlatformScope(user);
        try {
            const { data } = await this.paymentServiceClient.delete(`/api/v1/payment-methods/${id}`, {
                headers: this.buildInternalHeaders(),
            });

            await this.cacheService.invalidateByPattern('payment:methods:*');
            await this.cacheService.invalidateByPattern('landing:home:*');

            return data;
        } catch (error) {
            this.handleError(error);
        }
    }

    // ─── Program Payment Method Endpoints ────────────────────────────────────────
    // Proxies to the Go payment service's per-program payment method overlay
    // routes. Fallback contract: a program with 0 overlay rows is "unconfigured"
    // and the merged GET returns all active master methods as-is; a program
    // with >=1 overlay row is "configured" and returns only its enabled,
    // overridden methods. PUT is full-replace — a nil/omitted override field
    // clears that override rather than merging with the previous value, so
    // callers must always send the complete override set for a method.

    @Get('programs/:programId/methods')
    @ApiOperation({ summary: 'List merged (fallback-aware) payment methods for a program (Admin)' })
    @ApiParam({ name: 'programId', description: 'Program ID (UUID)' })
    @ApiResponse({ status: 200, description: 'Merged program payment methods list' })
    async listProgramMethods(@Param('programId') programId: string, @CurrentUser() user?: CurrentUserData) {
        if (!this.isValidUUID(programId)) throw new HttpException('Invalid program id', 400);
        await this.assertCanAccessProgram(user, programId);
        try {
            const cacheKey = CACHE_KEYS.PROGRAM_PAYMENT_METHODS(programId);

            const cached = await this.cacheService.get(cacheKey);
            if (cached) return cached;

            // include_disabled: the console needs every shared method, not just
            // the ones already enabled, or there is no way to attach an existing
            // method to a configured program — the gap that pushed admins into
            // creating duplicate master rows. Portal reads deliberately omit it.
            const { data } = await this.paymentServiceClient.get(
                `/api/v1/programs/${programId}/payment-methods`,
                { params: { include_disabled: true }, headers: this.buildInternalHeaders() },
            );

            await this.cacheService.set(cacheKey, data, CACHE_TTL.MEDIUM);

            return data;
        } catch (error) {
            this.handleError(error);
        }
    }

    @Put('programs/:programId/methods/:methodId')
    @AuditTrail({ entityType: 'ProgramPaymentMethod', action: ChangeType.update, idParam: 'methodId' })
    @ApiOperation({ summary: 'Upsert a single per-program payment method override (Admin)' })
    @ApiParam({ name: 'programId', description: 'Program ID (UUID)' })
    @ApiParam({ name: 'methodId', description: 'Payment method ID (UUID)' })
    @ApiBody({ type: UpsertProgramMethodDto })
    @ApiResponse({ status: 200, description: 'Program payment method override saved' })
    async upsertProgramMethod(
        @Param('programId') programId: string,
        @Param('methodId') methodId: string,
        @Body() body: UpsertProgramMethodDto,
        @CurrentUser() user?: CurrentUserData,
    ) {
        if (!this.isValidUUID(programId)) throw new HttpException('Invalid program id', 400);
        if (!this.isValidUUID(methodId)) throw new HttpException('Invalid payment method id', 400);
        await this.assertCanAccessProgram(user, programId, PROGRAM_PAYMENT_CONFIG_PERMISSIONS);
        try {
            const { data } = await this.paymentServiceClient.put(
                `/api/v1/programs/${programId}/payment-methods/${methodId}`,
                body,
                { headers: this.buildInternalHeaders() },
            );

            // Program-scoped writes only ever affect this program's merged view —
            // never touch the global `payment:methods:*` cache.
            // Also invalidate the portal's own view of this program (audit M50):
            // PROGRAM_PAYMENT_METHODS_PORTAL is a separate key (different payload:
            // available_only=true vs this endpoint's include_disabled=true), so a
            // single-key delete of PROGRAM_PAYMENT_METHODS above does not reach it.
            await Promise.all([
                this.cacheService.invalidateKey(CACHE_KEYS.PROGRAM_PAYMENT_METHODS(programId)),
                this.cacheService.invalidateKey(CACHE_KEYS.PROGRAM_PAYMENT_METHODS_PORTAL(programId)),
                this.cacheService.invalidateKey(CACHE_KEYS.LANDING_PAYMENT_METHODS(programId)),
            ]);

            return data;
        } catch (error) {
            this.handleError(error);
        }
    }

    @Put('programs/:programId/methods')
    @AuditTrail({ entityType: 'ProgramPaymentMethod', action: ChangeType.bulk_update, idParam: 'programId' })
    @ApiOperation({ summary: 'Bulk upsert the full set of per-program payment method overrides (Admin)' })
    @ApiParam({ name: 'programId', description: 'Program ID (UUID)' })
    @ApiBody({ type: BulkUpsertProgramMethodsDto })
    @ApiResponse({ status: 200, description: 'Program payment method overrides saved' })
    async bulkUpsertProgramMethods(
        @Param('programId') programId: string,
        @Body() body: BulkUpsertProgramMethodsDto,
        @CurrentUser() user?: CurrentUserData,
    ) {
        if (!this.isValidUUID(programId)) throw new HttpException('Invalid program id', 400);
        await this.assertCanAccessProgram(user, programId, PROGRAM_PAYMENT_CONFIG_PERMISSIONS);
        try {
            const { data } = await this.paymentServiceClient.put(
                `/api/v1/programs/${programId}/payment-methods`,
                body,
                { headers: this.buildInternalHeaders() },
            );

            // See upsertProgramMethod above: also bust the portal's separate
            // cached view (audit M50).
            await Promise.all([
                this.cacheService.invalidateKey(CACHE_KEYS.PROGRAM_PAYMENT_METHODS(programId)),
                this.cacheService.invalidateKey(CACHE_KEYS.PROGRAM_PAYMENT_METHODS_PORTAL(programId)),
                this.cacheService.invalidateKey(CACHE_KEYS.LANDING_PAYMENT_METHODS(programId)),
            ]);

            return data;
        } catch (error) {
            this.handleError(error);
        }
    }

    // ─── Private Helpers ──────────────────────────────────────────────────────────

    private async getPaymentMethodCatalog(): Promise<Array<{ value: string; label: string }>> {
        try {
            // Same cache key/TTL as listMethods() above for the identical
            // no-filter call (query === {}) — this endpoint was fetched
            // uncached on every listInvoices/getInvoice (audit M149) even
            // though listMethods and the per-program overlay both cache it.
            const cacheKey = CACHE_KEYS.PAYMENT_METHODS(JSON.stringify({}));

            const cached = await this.cacheService.get(cacheKey);
            const data = cached ?? (await this.paymentServiceClient.get('/api/v1/payment-methods', {
                headers: this.buildInternalHeaders(),
            })).data;

            if (!cached) {
                await this.cacheService.set(cacheKey, data, CACHE_TTL.MEDIUM);
            }

            const payload = data as {
                data?: Array<Record<string, unknown>>;
            } | Array<Record<string, unknown>>;
            const methods = Array.isArray(payload)
                ? payload
                : Array.isArray(payload?.data)
                    ? payload.data
                    : [];

            const dedup = new Map<string, { value: string; label: string }>();
            for (const method of methods) {
                const rawValue = this.pickString(method.code, method.id, method.name, method.display_name);
                if (!rawValue) continue;
                const value = rawValue.trim();
                if (!value) continue;
                const normalizedValue = value.toLowerCase();
                if (this.isUnknownMethod(normalizedValue)) continue;

                const label = this.pickString(method.display_name, method.name) ?? this.humanizeToken(value);
                if (!dedup.has(normalizedValue)) {
                    dedup.set(normalizedValue, { value, label });
                }
            }

            return Array.from(dedup.values()).sort((a, b) => a.label.localeCompare(b.label));
        } catch (error) {
            this.logger.warn(`Failed to load payment method catalog: ${(error as Error).message}`);
            return [];
        }
    }

    private async enrichInvoicePaymentMethods(
        invoices: Array<{ paymentMethod: string | null; externalTransactionId?: string | null }>,
        catalog: Array<{ value: string; label: string }>,
    ): Promise<void> {
        // The per-row lookup key is externalTransactionId (each unresolved row
        // fetches /api/v1/payments/{externalTransactionId} to derive its method),
        // not the raw paymentMethod string — paymentMethod is never used to make
        // the call, only checked to see whether resolution is needed at all. So
        // the correct dedupe key is the distinct set of externalTransactionIds
        // among rows still needing resolution: fetch each transaction once via
        // Promise.all, then map the result back onto every row sharing that id.
        // This keeps output identical to the old one-fetch-per-row version while
        // collapsing duplicate outbound HTTP calls when multiple rows reference
        // the same transaction id.
        const rowsNeedingResolution: Array<{ invoice: { paymentMethod: string | null; externalTransactionId?: string | null }; txnId: string }> = [];
        for (const invoice of invoices) {
            const normalizedExisting = this.normalizePaymentMethod(invoice.paymentMethod, catalog);
            if (normalizedExisting) {
                invoice.paymentMethod = normalizedExisting.label;
                continue;
            }
            if (!invoice.externalTransactionId) {
                invoice.paymentMethod = null;
                continue;
            }
            rowsNeedingResolution.push({ invoice, txnId: invoice.externalTransactionId });
        }

        const distinctTxnIds = Array.from(new Set(rowsNeedingResolution.map((row) => row.txnId)));
        const resolvedByTxnId = new Map<string, string | null>();
        await Promise.all(distinctTxnIds.map(async (txnId) => {
            try {
                const { data } = await this.paymentServiceClient.get(
                    `/api/v1/payments/${txnId}`,
                    { headers: this.buildInternalHeaders() },
                );
                const transaction = data as Record<string, unknown>;
                const extracted = this.extractPaymentMethodFromTransaction(transaction);
                const normalizedFromTransaction = this.normalizePaymentMethod(extracted, catalog);
                resolvedByTxnId.set(txnId, normalizedFromTransaction?.label ?? null);
            } catch (error) {
                this.logger.debug(`Could not resolve payment method for tx ${txnId}: ${(error as Error).message}`);
                resolvedByTxnId.set(txnId, null);
            }
        }));

        for (const row of rowsNeedingResolution) {
            row.invoice.paymentMethod = resolvedByTxnId.get(row.txnId) ?? null;
        }
    }

    private extractPaymentMethodFromTransaction(transaction: Record<string, unknown>): string | null {
        const source = this.unwrapPayloadObject(transaction);
        const providerFromGatewayResponse = this.extractGatewayResponseProvider(source);
        if (providerFromGatewayResponse) return providerFromGatewayResponse;
        return this.findPaymentMethodDeep(source, 0);
    }

    /**
     * The Go payment service stamps the real gateway into gateway_response.provider
     * at charge time (e.g. "xendit"), independent of the legacy payment_method_id
     * code (e.g. "midtrans_cc") a method was originally configured with. Preferring
     * this field over the method-code-derived label fixes the display half of the
     * gateway-naming drift without requiring the stored mapping to be corrected
     * first.
     */
    private extractGatewayResponseProvider(transaction: Record<string, unknown>): string | null {
        const gatewayResponse = transaction.gateway_response;
        if (!gatewayResponse || typeof gatewayResponse !== 'object' || Array.isArray(gatewayResponse)) {
            return null;
        }
        const provider = (gatewayResponse as Record<string, unknown>).provider;
        return typeof provider === 'string' && provider.trim() ? provider.trim() : null;
    }

    private findPaymentMethodDeep(value: unknown, depth: number): string | null {
        if (depth > 5 || value === null || value === undefined) {
            return null;
        }

        if (typeof value === 'string') {
            return this.isUnknownMethod(value) ? null : value;
        }

        if (Array.isArray(value)) {
            for (const item of value) {
                const found = this.findPaymentMethodDeep(item, depth + 1);
                if (found) return found;
            }
            return null;
        }

        if (typeof value !== 'object') {
            return null;
        }

        const record = value as Record<string, unknown>;
        const direct = this.pickString(
            record.payment_method,
            record.paymentMethod,
            record.payment_method_id,
            record.paymentMethodId,
            record.payment_method_name,
            record.paymentMethodName,
            record.method_name,
            record.method,
        );
        if (direct && !this.isUnknownMethod(direct)) {
            return direct;
        }

        for (const nested of Object.values(record)) {
            const found = this.findPaymentMethodDeep(nested, depth + 1);
            if (found) return found;
        }
        return null;
    }

    private unwrapPayloadObject(payload: Record<string, unknown>): Record<string, unknown> {
        if (payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
            return payload.data as Record<string, unknown>;
        }
        return payload;
    }

    private extractTransactionsFromPaymentPayload(
        payload: unknown,
        catalog: Array<{ value: string; label: string }>,
    ): Array<Record<string, unknown>> {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return [];
        }

        const source = this.unwrapPayloadObject(payload as Record<string, unknown>);
        const rawTransactions = Array.isArray(source.transactions) ? source.transactions : [];

        return rawTransactions
            .filter(
                (item): item is Record<string, unknown> =>
                    Boolean(item) && typeof item === 'object' && !Array.isArray(item),
            )
            .map((item) => this.decoratePaymentTransaction(item, catalog));
    }

    private decoratePaymentTransaction(
        transaction: Record<string, unknown>,
        catalog: Array<{ value: string; label: string }>,
    ): Record<string, unknown> {
        const source = this.unwrapPayloadObject(transaction);
        const extractedMethod = this.extractPaymentMethodFromTransaction(source);
        const normalizedMethod = this.normalizePaymentMethod(extractedMethod, catalog);

        return {
            ...source,
            payment_method_label: normalizedMethod?.label ?? null,
        };
    }

    private pickCurrentTransaction(
        transactions: Array<Record<string, unknown>>,
        externalTransactionId: string | null,
    ): Record<string, unknown> | null {
        if (transactions.length === 0) return null;
        if (!externalTransactionId) return transactions[0];

        const matched = transactions.find((transaction) =>
            this.matchesTransaction(transaction, externalTransactionId),
        );
        return matched ?? transactions[0];
    }

    private matchesTransaction(
        transaction: Record<string, unknown>,
        externalTransactionId: string,
    ): boolean {
        const transactionId = this.pickString(
            transaction.id,
            transaction.transaction_id,
            transaction.transactionId,
        );
        return transactionId === externalTransactionId;
    }

    private normalizePaymentMethod(
        rawMethod: string | null,
        catalog: Array<{ value: string; label: string }>,
    ): { value: string; label: string } | null {
        if (!rawMethod) return null;
        const token = rawMethod.trim();
        if (!token) return null;
        const normalizedToken = token.toLowerCase();
        if (this.isUnknownMethod(normalizedToken)) return null;

        const matched = catalog.find((item) => {
            const value = item.value.toLowerCase();
            const label = item.label.toLowerCase();
            return value === normalizedToken || label === normalizedToken;
        });
        if (matched) {
            return matched;
        }

        return { value: token, label: this.humanizeToken(token) };
    }

    private isUnknownMethod(value: string): boolean {
        return ['unknown', '-', 'n/a', 'na', 'null', 'undefined'].includes(value.trim().toLowerCase());
    }

    private pickString(...values: unknown[]): string | null {
        for (const value of values) {
            if (typeof value === 'string' && value.trim()) {
                return value;
            }
        }
        return null;
    }

    private humanizeToken(value: string): string {
        const token = value.trim();
        if (!token) return '';
        return token
            .replace(/[_-]+/g, ' ')
            .replace(/\s+/g, ' ')
            .replace(/\b\w/g, (char) => char.toUpperCase());
    }

    private toInvoiceDto(invoice: any) {
        const pricingTier = invoice.pricingTier as
            | {
                id: string;
                name: string;
                feeType: string;
                usdPrice?: { toString(): string } | number | null;
                idrPrice?: { toString(): string } | number | null;
            }
            | undefined;

        // Dual-price snapshots frozen at intent creation. `amount`/`currency`
        // remain the canonical settlement values (flipped to IDR on manual
        // confirm); these are reference fields so admin views can show both
        // sides of the dual price even after settlement.
        const amountUsd =
            invoice.amountUsd === null || invoice.amountUsd === undefined
                ? null
                : Number(invoice.amountUsd);
        const amountIdr =
            invoice.amountIdr === null || invoice.amountIdr === undefined
                ? null
                : Number(invoice.amountIdr);

        return {
            id: invoice.id as string,
            applicationId: invoice.applicationId as string,
            amount: Number(invoice.amount),
            currency: invoice.currency as string,
            amountUsd,
            amountIdr,
            status: invoice.status as string,
            paymentMethod: invoice.paymentMethod as string | null,
            paidAt: invoice.paidAt ? (invoice.paidAt as Date).toISOString() : null,
            externalTransactionId: invoice.externalTransactionId as string | null,
            externalIntentId: invoice.externalIntentId as string | null,
            pricingTier: pricingTier
                ? {
                    id: pricingTier.id,
                    name: pricingTier.name,
                    feeType: pricingTier.feeType,
                    usdPrice:
                        pricingTier.usdPrice === null || pricingTier.usdPrice === undefined
                            ? null
                            : Number(pricingTier.usdPrice),
                    idrPrice:
                        pricingTier.idrPrice === null || pricingTier.idrPrice === undefined
                            ? null
                            : Number(pricingTier.idrPrice),
                }
                : null,
            // Verifier audit trail — set when an admin approves, rejects, or
            // manually overrides the invoice. Null on auto-progressed invoices.
            verifiedBy: (invoice.verifiedBy ?? null) as string | null,
            verifiedAt: invoice.verifiedAt ? (invoice.verifiedAt as Date).toISOString() : null,
            rejectionReason: (invoice.rejectionReason ?? null) as string | null,
            followUpStatus:
                invoice.status === PaymentStatus.cancelled
                    ? (
                        this.isParticipantInitiatedCancellationReason(invoice.rejectionReason)
                            ? 'participant_cancelled'
                            : 'payment_cancelled_issue'
                    )
                    : invoice.status === PaymentStatus.failed
                        ? (invoice.verifiedBy ? 'manual_proof_rejected' : 'payment_failed')
                        : null,
            application: {
                status: invoice.application.status as string,
                applicationCategory: invoice.application.applicationCategory as string | null,
                ticketStatus: invoice.application.ticketStatus as string | null,
            },
            participant: {
                id: invoice.application.participant.id as string,
                fullName: invoice.application.participant.fullName as string,
                userId: invoice.application.participant.userId as string,
                email: (invoice.application.participant.user?.email ?? null) as string | null,
                nationality: (invoice.application.participant.nationality ?? null) as string | null,
                originCountry: (invoice.application.participant.originCountry ?? null) as string | null,
                ambassador: invoice.application.participant.user?.ambassador
                    ? {
                        isActive: invoice.application.participant.user.ambassador.isActive as boolean,
                        isSameProgram: invoice.application.participant.user.ambassador.programId === (invoice.application.programId as string | undefined),
                    }
                    : null,
            },
            createdAt: (invoice.createdAt as Date).toISOString(),
            updatedAt: (invoice.updatedAt as Date).toISOString(),
        };
    }

    private async resolveIconUrl(icon: string, user: CurrentUserData): Promise<string> {
        this.logger.log(`Resolving icon UUID: ${icon}. User: ${user.userId}, Brand: ${user.brandId}`);
        let candidate = icon.trim();
        if (!this.isValidUUID(candidate)) {
            const extracted = this.extractUuidFromString(candidate);
            if (!extracted) {
                this.logger.debug(`Icon ${icon} is not a valid UUID, returning as is`);
                return icon;
            }
            candidate = extracted;
        }

        try {
            const fileInfo = await this.fileService.getFile(candidate, user.userId, user.brandId);
            this.logger.log(`Resolved file info received`);

            const data = (fileInfo.data || fileInfo) as Record<string, string | undefined>;
            const resolvedUrl = data.url || data.display_url;

            if (resolvedUrl) {
                this.logger.log(`Resolved URL: ${resolvedUrl}`);
                return resolvedUrl;
            }

            if (data.download_url) {
                this.logger.log(`Using download URL: ${data.download_url}`);
                return data.download_url;
            }

            this.logger.warn(`File info found but no URL property. Keys: ${Object.keys(data)}`);
            return icon;

        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`Failed to resolve icon UUID: ${icon}. Error: ${message}`);
            const response = (error as { response?: { status?: number; data?: unknown } })?.response;
            if (response) {
                this.logger.warn(`Error details: ${response.status ?? 'unknown'} ${JSON.stringify(response.data)}`);
            }
            return icon;
        }
    }

    // ─── Admin scope ──────────────────────────────────────────────────────────────
    // Same programme-scope rule as ApplicationsController.assertCanReviewApplication.
    // Platform scope passes untouched. Everyone else must hold the programme the
    // invoice's application belongs to, read from the row; "missing" and "not
    // yours" answer the same 404 so invoice ids cannot be probed across brands.
    // Runs before any Go payment-service call and outside the try/handleError
    // blocks (handleError would turn these into a 500).

    private async assertCanAccessProgram(
        user: CurrentUserData | undefined,
        programId: string,
        requiredPermissions?: readonly string[],
    ): Promise<void> {
        const scope = await getRequestAdminScope(this.readPrisma, { user });
        if (scope.kind !== 'platform') {
            await assertProgramAccess(this.readPrisma, scope, programId);
            if (requiredPermissions) {
                await assertProgramPermission(this.readPrisma, user, programId, requiredPermissions);
            }
        }
    }

    // Ids that match no row are left to the route's own not-found/skip handling.
    // Ownership is read from the PRIMARY, the same place every route acts on: a
    // lagging replica would miss a fresh invoice, skip its check and fail open.
    // requiredPermissions: in scope but lacking them answers 403 (after the 404).
    private async assertCanAccessInvoices(
        user: CurrentUserData | undefined,
        invoiceIds: string[],
        requiredPermissions?: readonly string[],
    ): Promise<void> {
        const scope = await getRequestAdminScope(this.readPrisma, { user });
        if (scope.kind === 'platform') return;

        const notFound = () => new NotFoundException('Invoice not found');
        const rows = await this.prisma.applicationInvoice.findMany({
            where: { id: { in: invoiceIds } },
            select: { application: { select: { programId: true } } },
        });
        for (const programId of new Set(rows.map((row) => row.application?.programId))) {
            if (!programId) throw notFound();
            await orNotFound(() => assertProgramAccess(this.readPrisma, scope, programId), notFound);
            if (requiredPermissions) {
                await assertProgramPermission(this.readPrisma, user, programId, requiredPermissions);
            }
        }
    }

    // The global payment_methods master feeds every programme that has no
    // per-programme override, so editing it is a platform-wide change.
    private async assertPlatformScope(user: CurrentUserData | undefined): Promise<void> {
        const scope = await getRequestAdminScope(this.readPrisma, { user });
        if (scope.kind !== 'platform') {
            throw new ForbiddenException('This action is restricted to platform administrators.');
        }
    }

    private isValidUUID(uuid: string): boolean {
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-5][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        return uuidRegex.test(uuid);
    }

    private extractUuidFromString(value: string): string | null {
        const match = value.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-5][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}/i);
        return match?.[0] ?? null;
    }

    /**
     * Source-of-truth check against the payment service: is the invoice's linked
     * intent/transaction actually settled at the gateway? Used to confirm a real
     * payment when the local invoice is still 'processing' (drift). Fails CLOSED
     * (returns false) on any error so the manual-override path still guards.
     */
    private async isGatewaySettled(
        invoice: { externalIntentId?: string | null; externalTransactionId?: string | null },
    ): Promise<boolean> {
        const ref =
            (invoice.externalTransactionId && invoice.externalTransactionId.trim())
            || (invoice.externalIntentId && invoice.externalIntentId.trim());
        if (!ref) return false;
        try {
            const { data } = await this.paymentServiceClient.get(
                `/api/v1/payments/${ref}`,
                { headers: this.buildInternalHeaders() },
            );
            return this.isGatewayPayloadSettled(data);
        } catch (error) {
            this.logger.warn(`Gateway settle-check failed for ${ref}: ${(error as Error).message}`);
            return false;
        }
    }

    /**
     * A payment-service GET returns either a transaction (status SUCCESS) or an
     * intent (status SUCCEEDED, plus a transactions[] array). Treat any of those
     * SUCCESS/SUCCEEDED signals as settled.
     */
    private isGatewayPayloadSettled(data: unknown): boolean {
        const payload = (data ?? {}) as { status?: unknown; transactions?: unknown };
        const top = String(payload.status ?? '').toUpperCase();
        if (top === 'SUCCEEDED' || top === 'SUCCESS') return true;
        const txns = Array.isArray(payload.transactions) ? payload.transactions : [];
        return txns.some(
            (t) => String((t as { status?: unknown })?.status ?? '').toUpperCase() === 'SUCCESS',
        );
    }

    private handleError(error: unknown): never {
        const err = error as { response?: { status: number; data: unknown }; message?: string };
        if (err.response) {
            this.logger.error(`Payment Service Error: ${err.response.status} - ${JSON.stringify(err.response.data)}`);
            const status = err.response.status;
            // Forward 4xx user-facing errors from payment service; mask 5xx
            if (status >= 400 && status < 500) {
                throw new HttpException(extractDownstreamMessage(err.response.data, 'Payment request failed'), status);
            }
            throw new HttpException('Payment service unavailable. Please try again later.', 503);
        }
        this.logger.error(`Internal Error: ${err.message}`);
        throw new HttpException('Something went wrong. Please try again later.', 500);
    }

    private buildInternalHeaders(): Record<string, string> {
        if (!this.paymentServiceInternalKey) {
            return {};
        }

        return {
            'X-Internal-Service-Key': this.paymentServiceInternalKey,
        };
    }
}
