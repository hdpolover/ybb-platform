// src/modules/payments/application/utils/payment-conversion-event.util.spec.ts
import { buildPaymentConversionEvent, PaymentConversionInvoice } from './payment-conversion-event.util';

const invoice = (feeType: string, overrides: Partial<PaymentConversionInvoice> = {}): PaymentConversionInvoice => ({
    id: 'inv-9',
    amount: 250,
    currency: 'usd',
    pricingTier: { feeType },
    application: {
        applicationCategory: 'self_funded',
        program: { brandId: 'brand-1' },
        participant: {
            userId: 'u-1',
            phoneCountryCode: '+62',
            phoneNumber: '812',
            adAttribution: { fbp: 'fb.1.a' },
            user: { email: 'a@b.co' },
        },
    },
    ...overrides,
});

describe('buildPaymentConversionEvent', () => {
    it('registration_fee -> Purchase / purchase_<id>', () => {
        expect(buildPaymentConversionEvent(invoice('registration_fee'))).toMatchObject({
            brandId: 'brand-1',
            eventName: 'Purchase',
            eventId: 'purchase_inv-9',
            customData: { value: 250, currency: 'USD', content_category: 'self_funded', content_name: 'registration_fee' },
            userData: { email: 'a@b.co', phone: '+62812', externalId: 'u-1' },
            fbp: 'fb.1.a',
        });
    });

    it.each(['program_fee_1', 'program_fee_2'])('%s -> ProgramFeePaid / programfee_<id> with content_name', (feeType) => {
        expect(buildPaymentConversionEvent(invoice(feeType))).toMatchObject({
            eventName: 'ProgramFeePaid',
            eventId: 'programfee_inv-9',
            customData: { content_name: feeType },
        });
    });

    it('returns null without an owning program brand', () => {
        expect(
            buildPaymentConversionEvent(invoice('program_fee_1', { application: { program: { brandId: null } } })),
        ).toBeNull();
    });
});
