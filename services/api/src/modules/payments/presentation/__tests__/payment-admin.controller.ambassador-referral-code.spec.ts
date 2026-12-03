// src/modules/payments/presentation/__tests__/payment-admin.controller.ambassador-referral-code.spec.ts
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { PaymentAdminController } from '../payment-admin.controller';
import { PaymentServiceHttpClient } from '../../infrastructure/services/payment-service-http.client';
import { PaymentGatewayClient } from '../../infrastructure/services/payment-gateway.client';
import { FileServiceClient } from '@modules/files/infrastructure/clients/file-service.client';
import { CacheService } from '@shared/infrastructure/cache/cache.service';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { PrismaReadService } from '@shared/infrastructure/prisma/prisma-read.service';
import { RabbitMQProducerService } from '@shared/infrastructure/rabbitmq/rabbitmq-producer.service';
import { JwtAuthGuard } from '@modules/auth/infrastructure/guards/jwt-auth.guard';
import { RolesGuard } from '@modules/auth/infrastructure/guards/roles.guard';

// Ambassador login is email + referral code, so the pair must never reach
// payments staff. Platform-scope caller: programme scope is covered elsewhere.
jest.mock('@shared/guards/admin-scope.guard', () => ({
    ...jest.requireActual('@shared/guards/admin-scope.guard'),
    getRequestAdminScope: async () => ({ kind: 'platform', allowedProgramIds: null }),
}));

const PROGRAM_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const INVOICE_ID = '11111111-1111-4111-8111-111111111111';
const SECRET_CODE = 'SECRET123';

// Mimics what Prisma returns if the select still asks for the code.
const invoiceRow = {
    id: INVOICE_ID,
    status: 'unpaid',
    amount: 1000000,
    currency: 'IDR',
    applicationId: 'app-1',
    externalTransactionId: null,
    externalIntentId: null,
    pricingTierId: 'tier-1',
    paymentMethod: null,
    rejectionReason: null,
    verifiedBy: null,
    paidAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    pricingTier: { id: 'tier-1', name: 'Tier 1', feeType: 'registration_fee', usdPrice: null, idrPrice: null },
    application: {
        id: 'app-1',
        programId: PROGRAM_ID,
        participant: {
            id: 'participant-1',
            fullName: 'Test User',
            userId: 'user-1',
            user: {
                id: 'user-1',
                email: 'test@example.com',
                ambassador: { id: 'amb-1', referralCode: SECRET_CODE, isActive: true, programId: PROGRAM_ID },
            },
        },
    },
};

function buildMockPrisma() {
    return {
        $queryRaw: jest.fn().mockResolvedValue([]),
        applicationInvoice: {
            findMany: jest.fn().mockResolvedValue([invoiceRow]),
            findUnique: jest.fn().mockResolvedValue(invoiceRow),
            count: jest.fn().mockResolvedValue(1),
            groupBy: jest.fn().mockResolvedValue([]),
            aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null }, _avg: { amount: null }, _count: { id: 0 } }),
        },
        programPricingTier: { findMany: jest.fn().mockResolvedValue([]) },
        participantApplication: { groupBy: jest.fn().mockResolvedValue([]) },
    };
}

async function buildController(mockPrisma: ReturnType<typeof buildMockPrisma>) {
    const module: TestingModule = await Test.createTestingModule({
        controllers: [PaymentAdminController],
        providers: [
            { provide: PaymentServiceHttpClient, useValue: { get: jest.fn(), post: jest.fn() } },
            { provide: PaymentGatewayClient, useValue: { voidTransaction: jest.fn() } },
            { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue('') } },
            { provide: FileServiceClient, useValue: {} },
            { provide: CacheService, useValue: { invalidateInvoiceCache: jest.fn() } },
            { provide: PrismaService, useValue: mockPrisma },
            { provide: PrismaReadService, useValue: mockPrisma },
            { provide: RabbitMQProducerService, useValue: { emit: jest.fn() } },
        ],
    })
        .overrideGuard(JwtAuthGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(RolesGuard)
        .useValue({ canActivate: () => true })
        .compile();

    const controller = module.get<PaymentAdminController>(PaymentAdminController);
    jest
        .spyOn(controller as unknown as { getPaymentMethodCatalog: () => Promise<unknown[]> }, 'getPaymentMethodCatalog')
        .mockResolvedValue([]);
    return controller;
}

function ambassadorSelect(call: { include: any }) {
    return call.include.application.include.participant.include.user.select.ambassador.select;
}

describe('PaymentAdminController — ambassador referral code is not exposed', () => {
    let mockPrisma: ReturnType<typeof buildMockPrisma>;
    let controller: PaymentAdminController;

    beforeEach(async () => {
        mockPrisma = buildMockPrisma();
        controller = await buildController(mockPrisma);
    });

    it('listInvoices: payer ambassador block has isActive and isSameProgram but no referralCode', async () => {
        const result = await controller.listInvoices({ programId: PROGRAM_ID });

        const ambassador = result.data[0].participant.ambassador;
        expect(ambassador).toEqual({ isActive: true, isSameProgram: true });
        expect(JSON.stringify(result)).not.toContain(SECRET_CODE);
        const [[findManyArg]] = (mockPrisma.applicationInvoice.findMany as jest.Mock).mock.calls;
        expect(ambassadorSelect(findManyArg)).not.toHaveProperty('referralCode');
    });

    it('getInvoice: payer ambassador block has isActive and isSameProgram but no referralCode', async () => {
        const result = await controller.getInvoice(INVOICE_ID);

        expect(result.participant.ambassador).toEqual({ isActive: true, isSameProgram: true });
        expect(JSON.stringify(result)).not.toContain(SECRET_CODE);
        const [[findUniqueArg]] = (mockPrisma.applicationInvoice.findUnique as jest.Mock).mock.calls;
        expect(ambassadorSelect(findUniqueArg)).not.toHaveProperty('referralCode');
    });
});
