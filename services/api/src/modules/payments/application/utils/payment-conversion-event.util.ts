// src/modules/payments/application/utils/payment-conversion-event.util.ts
import { Prisma } from '@prisma/client';
import { parseAdAttribution } from '@modules/auth/application/services/ad-attribution.util';
import type { ServerCapiEventParams } from '@modules/meta/meta-capi.service';

// The invoice shape both settle paths (payment-events controller and the
// reconciler) already have loaded; kept structural so neither re-queries.
export interface PaymentConversionInvoice {
    id: string;
    amount: Prisma.Decimal | number;
    currency: string | null;
    pricingTier?: { feeType?: string | null } | null;
    application?: {
        applicationCategory?: string | null;
        program?: { brandId?: string | null } | null;
        participant?: {
            userId?: string | null;
            phoneNumber?: string | null;
            phoneCountryCode?: string | null;
            adAttribution?: Prisma.JsonValue | null;
            user?: { email?: string | null } | null;
        } | null;
    } | null;
}

/**
 * Builds the server-side Purchase / ProgramFeePaid conversion for a paid
 * invoice. Single source for the payment.succeeded controller AND the
 * reconciler so the two can never drift. Returns null when the owning
 * program's brand is unknown (nothing to route the event to).
 *
 * eventId MUST byte-for-byte match the browser's
 * `${isRegistrationFee ? 'purchase' : 'programfee'}_${invoice.id}` or Meta's
 * dedupe silently fails. content_name carries the raw PricingFeeType
 * (program_fee_1 / program_fee_2 ...) so ads can split batches.
 */
export function buildPaymentConversionEvent(invoice: PaymentConversionInvoice): ServerCapiEventParams | null {
    // Owning PROGRAM's brand, never a JWT/user home brand.
    const brandId = invoice.application?.program?.brandId;
    if (!brandId) return null;

    const feeType = invoice.pricingTier?.feeType ?? undefined;
    const isRegistrationFee = feeType === 'registration_fee';
    const participant = invoice.application?.participant;

    return {
        brandId,
        eventName: isRegistrationFee ? 'Purchase' : 'ProgramFeePaid',
        eventId: `${isRegistrationFee ? 'purchase' : 'programfee'}_${invoice.id}`,
        customData: {
            // The invoice's own settlement amount/currency, never a converted display price.
            value: Number(invoice.amount),
            currency: (invoice.currency || 'USD').toUpperCase(),
            content_category: invoice.application?.applicationCategory ?? undefined,
            content_name: feeType,
        },
        userData: {
            email: participant?.user?.email ?? undefined,
            phone: participant?.phoneNumber
                ? `${participant.phoneCountryCode ?? ''}${participant.phoneNumber}`
                : undefined,
            externalId: participant?.userId ?? undefined,
        },
        ...parseAdAttribution(participant?.adAttribution),
    };
}
