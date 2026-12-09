import { Controller, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { Ctx, EventPattern, Payload, RmqContext } from '@nestjs/microservices';
import { EmailService } from '../email/email.service';
import {
  DELIVERY_UNKNOWN_MESSAGE,
  DeliveryUnknownError,
} from '../email/delivery-unknown';
import { ReceiptService } from '../email/receipt.service';
import {
  maskEmail,
  summarizeEventPayload,
} from '../../common/logging/safe-log';
import {
  NotificationIdempotencyService,
  abbreviateDedupeKey,
} from './notification-idempotency.service';
import { RabbitMQProducerService } from '../../shared/rabbitmq/rabbitmq-producer.service';

type EventPayload = Record<string, unknown>;
type ReceiptItem = { name: string; quantity: number; price: number };
type LoaRecipient = {
  participantId: string;
  userId: string;
  email: string;
  fullName: string;
};
// Outcome reported back to the API per recipient, so the per-recipient send
// log can answer "did this participant get their letter?". This service has
// no database of its own, so reporting over the bus is the only write path.
type LoaSendResult = {
  participantId: string;
  providerMessageId: string | null;
  error: string | null;
};

// Admin-drafted reminder recipients. Same shape as LoaRecipient, kept separate
// so the two event contracts can evolve independently.
type ParticipantReminderRecipient = {
  participantId: string;
  userId: string;
  email: string;
  fullName: string;
};
type ParticipantReminderSendResult = {
  participantId: string;
  providerMessageId: string | null;
  error: string | null;
};

// Keeps a provider stack trace from bloating both the event and the audit
// row it lands in. The API truncates independently too.
const MAX_SEND_ERROR_LENGTH = 500;
type PricingTierAlertTier = {
  tierId: string;
  tierName: string;
  state: 'lapsed' | 'expiring';
  sinceDate?: string;
  daysDark?: number;
  coverageEndDate?: string;
};
type PricingTierAlertProgram = {
  programId: string;
  programName: string;
  brandName: string;
  tiers: PricingTierAlertTier[];
  // A participation category with NO purchasable registration tier right now.
  // Carried separately from `tiers` because the cause may be that the only
  // tier serving the category was DEACTIVATED, in which case there is no
  // lapsed/expiring tier row to hang the alert on at all.
  uncoveredCategories: string[];
};
type ReadinessRegressionBlocker = {
  ruleId: string;
  title: string;
  symptom: string;
};
type RmqMessage = {
  fields?: { redelivered?: boolean };
  content?: Buffer;
  properties?: {
    headers?: Record<string, unknown>;
    messageId?: string;
    correlationId?: string;
    contentType?: string;
    contentEncoding?: string;
    deliveryMode?: number;
    priority?: number;
    expiration?: string;
    timestamp?: number;
    type?: string;
    userId?: string;
    appId?: string;
  };
};
type RabbitChannel = {
  sendToQueue: (
    queue: string,
    content: Buffer,
    options?: {
      headers?: Record<string, unknown>;
      contentType?: string;
      contentEncoding?: string;
      deliveryMode?: number;
      priority?: number;
      expiration?: string;
      timestamp?: number;
      type?: string;
      userId?: string;
      appId?: string;
      persistent?: boolean;
      messageId?: string;
      correlationId?: string;
    },
  ) => boolean;
  ack: (message: unknown) => void;
  nack: (message: unknown, allUpTo?: boolean, requeue?: boolean) => void;
};

/**
 * Batches that record each recipient's outcome (sendOncePerRecipient), so
 * reprocessing one only sends what is still owed. A long batch can be cut
 * short by more than one redeploy, hence more than the single redelivery
 * grant other events get; still capped, in case the batch itself is what
 * kills the process.
 */
const RESUMABLE_EVENTS = new Set([
  'loa.batch.released',
  'reminder.participant.dispatch',
]);
const RESUMABLE_REDELIVERY_GRANTS = 5;

@Controller()
export class EventsController {
  private readonly logger = new Logger(EventsController.name);
  private readonly notificationQueue = 'notification_queue';
  private readonly maxRetryAttempts = parsePositiveInt(
    process.env.NOTIFICATION_QUEUE_MAX_RETRIES,
    3,
  );

  constructor(
    private readonly emailService: EmailService,
    private readonly receiptService: ReceiptService,
    private readonly idempotencyService: NotificationIdempotencyService,
    private readonly producer: RabbitMQProducerService,
  ) {}

  @EventPattern('notification.payment_succeeded')
  async handlePaymentSucceeded(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent('payment.succeeded', payload, context, async () => {
      this.logger.log(
        `Received payment.succeeded event: ${JSON.stringify(summarizeEventPayload(payload))}`,
      );

      const email = getString(payload, 'email');
      if (!email) return;

      const metadata = asRecord(payload.metadata);
      const items = getReceiptItems(metadata, 'item_details');
      // Both producers emit `description` at the top level (like `reason` on
      // payment.failed); metadata is the fallback. Reading metadata only made
      // every receipt say "Payment for services" instead of naming the tier.
      const description =
        getString(payload, 'description') ||
        getString(metadata, 'description') ||
        'Payment for services';
      const customerName =
        getString(metadata, 'customer_name') ||
        getString(payload, 'customer_name') ||
        'Customer';
      const orderId =
        getString(payload, 'order_id') ||
        getString(payload, 'payment_id') ||
        'unknown-order';
      const amount = getNumber(payload, 'amount');
      const currency = getString(payload, 'currency') || 'IDR';

      const rawBrand = asRecord(payload.brand);
      const brand = payload.brand
        ? {
            name: getString(rawBrand, 'name'),
            logoUrl: getString(rawBrand, 'logoUrl') ?? null,
            primaryColor: getString(rawBrand, 'primaryColor') ?? null,
            contactEmail: getString(rawBrand, 'contactEmail') ?? null,
            contactPhone: getString(rawBrand, 'contactPhone') ?? null,
            contactAddress: getString(rawBrand, 'contactAddress') ?? null,
            websiteUrl: getString(rawBrand, 'websiteUrl') ?? null,
          }
        : null;

      let receiptBuffer: Buffer | undefined;
      try {
        receiptBuffer = await this.receiptService.generateReceipt({
          orderId,
          amount,
          currency,
          customerName,
          customerEmail: email,
          date: new Date(),
          description,
          transactionReference: getString(payload, 'payment_id'),
          brand,
        });
      } catch (error) {
        this.logger.error(
          'Failed to generate receipt',
          error instanceof Error ? error.stack : String(error),
        );
      }

      await this.emailService.sendPaymentSuccessEmail(
        email,
        {
          name: customerName,
          amount,
          currency,
          orderId,
          description,
          program: getString(payload, 'program') || getString(metadata, 'program'),
          invoiceUrl:
            getString(payload, 'invoiceUrl') ||
            getString(payload, 'invoice_url') ||
            getString(metadata, 'invoice_url') ||
            getString(payload, 'paymentsPageUrl') ||
            getString(payload, 'payments_page_url') ||
            getString(metadata, 'payments_page_url') ||
            '#',
          paymentsPageUrl:
            getString(payload, 'paymentsPageUrl') ||
            getString(payload, 'payments_page_url') ||
            getString(metadata, 'payments_page_url') ||
            undefined,
          submissionPageUrl:
            getString(payload, 'submissionPageUrl') ||
            getString(payload, 'submission_page_url') ||
            getString(metadata, 'submission_page_url') ||
            undefined,
          items,
          brand: payload.brand ?? undefined,
        },
        receiptBuffer,
      );
    });
  }

  @EventPattern('notification.submission_nudge')
  async handleSubmissionNudge(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'notification.submission_nudge',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received notification.submission_nudge event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        if (!email) return;

        await this.emailService.sendSubmissionNudgeEmail(email, {
          name: getString(payload, 'customer_name') || 'Participant',
          program: getString(payload, 'program_name'),
          applicationId: getString(payload, 'application_id'),
          submissionUrl: getString(payload, 'submission_url') || '#',
          brand: payload.brand ?? undefined,
        });
      },
    );
  }

  @EventPattern('notification.draft_nudge')
  async handleDraftNudge(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'notification.draft_nudge',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received notification.draft_nudge event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        if (!email) return;

        await this.emailService.sendDraftNudgeEmail(email, {
          name: getString(payload, 'customer_name'),
          program: getString(payload, 'program_name'),
          nudgeNumber: getNumber(payload, 'nudge_number') || 1,
          submissionUrl: getString(payload, 'submission_url') || '#',
          deadline: getString(payload, 'deadline') || undefined,
          brand: payload.brand ?? undefined,
        });
      },
    );
  }

  @EventPattern('notification.funding_result')
  async handleFundingResult(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'notification.funding_result',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received notification.funding_result event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        if (!email) return;

        // Never guess: a wrong "you were selected" email is worse than none.
        const decision = getString(payload, 'decision');
        if (decision !== 'awarded' && decision !== 'not_awarded') {
          this.logger.warn(
            `Ignoring notification.funding_result with unknown decision for application ${getString(payload, 'application_id')}`,
          );
          return;
        }

        await this.emailService.sendFundingResultEmail(email, {
          name: getString(payload, 'customer_name'),
          program: getString(payload, 'program_name'),
          decision,
          portalUrl: getString(payload, 'portal_url') || '#',
          brand: payload.brand ?? undefined,
        });
      },
    );
  }

  @EventPattern('application.submitted')
  async handleApplicationSubmitted(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'application.submitted',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received application.submitted event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        if (!email) return;

        await this.emailService.sendApplicationSubmittedEmail(email, {
          name: getString(payload, 'customer_name') || 'Participant',
          program: getString(payload, 'program_name'),
          applicationId: getString(payload, 'application_id'),
          submittedAt: getString(payload, 'submitted_at'),
          portalUrl: getString(payload, 'portal_url') || '#',
          brand: payload.brand ?? undefined,
        });
      },
    );
  }

  @EventPattern('notification.application_accepted')
  async handleApplicationAccepted(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'notification.application_accepted',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received notification.application_accepted event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        if (!email) return;

        await this.emailService.sendApplicationAcceptedEmail(email, {
          name: getString(payload, 'customer_name') || 'Participant',
          program: getString(payload, 'program_name'),
          applicationId: getString(payload, 'application_id'),
          documentsUrl: getString(payload, 'documents_url') || '#',
          brand: payload.brand ?? undefined,
        });
      },
    );
  }

  @EventPattern('notification.document_approved')
  async handleDocumentApproved(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'notification.document_approved',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received notification.document_approved event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        const documentName = getString(payload, 'document_name');
        if (!email || !documentName) return;

        await this.emailService.sendDocumentApprovedEmail(email, {
          name: getString(payload, 'participant_name') || 'Participant',
          program: getString(payload, 'program_name'),
          documentName,
          brand: payload.brand ?? undefined,
        });
      },
    );
  }

  @EventPattern('notification.document_rejected')
  async handleDocumentRejected(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'notification.document_rejected',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received notification.document_rejected event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        const documentName = getString(payload, 'document_name');
        const note = getString(payload, 'note');
        if (!email || !documentName || !note) return;

        await this.emailService.sendDocumentRejectedEmail(email, {
          name: getString(payload, 'participant_name') || 'Participant',
          program: getString(payload, 'program_name'),
          documentName,
          note,
          brand: payload.brand ?? undefined,
        });
      },
    );
  }

  @EventPattern('notification.document_revision_requested')
  async handleDocumentRevisionRequested(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'notification.document_revision_requested',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received notification.document_revision_requested event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        const documentName = getString(payload, 'document_name');
        const note = getString(payload, 'note');
        if (!email || !documentName || !note) return;

        await this.emailService.sendDocumentRevisionRequestedEmail(email, {
          name: getString(payload, 'participant_name') || 'Participant',
          program: getString(payload, 'program_name'),
          documentName,
          note,
          brand: payload.brand ?? undefined,
        });
      },
    );
  }

  @EventPattern('notification.receipt_requested')
  async handleReceiptRequested(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent('receipt.requested', payload, context, async () => {
      this.logger.log(
        `Received receipt.requested event: ${JSON.stringify(summarizeEventPayload(payload))}`,
      );

      const email = getString(payload, 'email');
      if (!email) return;

      const metadata = asRecord(payload.metadata);
      // Both producers emit `description` at the top level (like `reason` on
      // payment.failed); metadata is the fallback. Reading metadata only made
      // every receipt say "Payment for services" instead of naming the tier.
      const description =
        getString(payload, 'description') ||
        getString(metadata, 'description') ||
        'Payment for services';
      const customerName =
        getString(payload, 'customer_name') ||
        getString(metadata, 'customer_name') ||
        'Customer';
      const orderId =
        getString(payload, 'order_id') ||
        getString(payload, 'payment_id') ||
        'unknown-order';
      const amount = getNumber(payload, 'amount');
      const currency = getString(payload, 'currency') || 'IDR';

      const rawBrand = asRecord(payload.brand);
      const brand = payload.brand
        ? {
            name: getString(rawBrand, 'name'),
            logoUrl: getString(rawBrand, 'logoUrl') ?? null,
            primaryColor: getString(rawBrand, 'primaryColor') ?? null,
            contactEmail: getString(rawBrand, 'contactEmail') ?? null,
            contactPhone: getString(rawBrand, 'contactPhone') ?? null,
            contactAddress: getString(rawBrand, 'contactAddress') ?? null,
            websiteUrl: getString(rawBrand, 'websiteUrl') ?? null,
          }
        : null;

      // Divergence from handlePaymentSucceeded: that handler swallows a
      // generateReceipt failure and still sends the payment-success email
      // without the PDF, because the success notification itself is the
      // primary payload. Here the PDF *is* the entire point of the email —
      // "your receipt is attached" with nothing attached is worse than no
      // email at all — so we let the error propagate. processEvent() will
      // nack the message and the queue's retry/DLX logic takes over.
      const receiptBuffer = await this.receiptService.generateReceipt({
        orderId,
        amount,
        currency,
        customerName,
        customerEmail: email,
        date: new Date(),
        description,
        transactionReference: getString(payload, 'payment_id'),
        brand,
      });

      await this.emailService.sendReceiptEmail(
        email,
        {
          name: customerName,
          amount,
          currency,
          orderId,
          description,
          invoiceUrl:
            getString(payload, 'invoiceUrl') ||
            getString(payload, 'invoice_url') ||
            getString(metadata, 'invoice_url') ||
            undefined,
          brand: payload.brand ?? undefined,
          program:
            getString(payload, 'program') || getString(metadata, 'program'),
          brandId: getString(payload, 'brandId'),
          programId: getString(payload, 'programId'),
        },
        receiptBuffer,
      );
    });
  }

  @EventPattern('notification.payment_created')
  async handlePaymentCreated(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent('payment.created', payload, context, async () => {
      this.logger.log(
        `Received payment.created event: ${JSON.stringify(summarizeEventPayload(payload))}`,
      );

      const status = getString(payload, 'status');
      const email = getString(payload, 'email');
      if (status !== 'PENDING_REVIEW' || !email) return;

      const metadata = asRecord(payload.metadata);
      await this.emailService.sendManualPaymentReceivedEmail(email, {
        name:
          getString(metadata, 'customer_name') ||
          getString(payload, 'customer_name') ||
          'Customer',
        amount: getNumber(payload, 'amount'),
        currency: getString(payload, 'currency') || 'IDR',
        orderId:
          getString(payload, 'order_id') ||
          getString(payload, 'payment_id') ||
          'unknown-order',
        program: getString(payload, 'program') || getString(metadata, 'program'),
        brand: payload.brand ?? undefined,
      });
    });
  }

  @EventPattern('notification.payment_failed')
  async handlePaymentFailed(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent('payment.failed', payload, context, async () => {
      this.logger.log(
        `Received payment.failed event: ${JSON.stringify(summarizeEventPayload(payload))}`,
      );

      const email = getString(payload, 'email');
      if (!email) return;

      const metadata = asRecord(payload.metadata);
      await this.emailService.sendPaymentFailedEmail(email, {
        name:
          getString(metadata, 'customer_name') ||
          getString(payload, 'customer_name') ||
          'Customer',
        amount: getNumber(payload, 'amount'),
        currency: getString(payload, 'currency') || 'IDR',
        orderId:
          getString(payload, 'order_id') ||
          getString(payload, 'payment_id') ||
          'unknown-order',
        reason:
          getString(payload, 'reason') ||
          getString(metadata, 'failure_reason') ||
          'Transaction could not be processed',
        brand: payload.brand ?? undefined,
      });
    });
  }

  @EventPattern('payment.rejected')
  async handlePaymentRejected(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent('payment.rejected', payload, context, async () => {
      this.logger.log(
        `Received payment.rejected event: ${JSON.stringify(summarizeEventPayload(payload))}`,
      );

      const email = getString(payload, 'email');
      if (!email) return;

      const metadata = asRecord(payload.metadata);
      await this.emailService.sendPaymentRejectedEmail(email, {
        name:
          getString(payload, 'customer_name') ||
          getString(metadata, 'customer_name') ||
          'Participant',
        amount: getNumber(payload, 'amount'),
        currency: getString(payload, 'currency') || 'IDR',
        program: getString(payload, 'program') || getString(metadata, 'program'),
        orderId:
          getString(payload, 'order_id') ||
          getString(payload, 'invoice_id') ||
          getString(metadata, 'invoice_id') ||
          'unknown-invoice',
        reason:
          getString(payload, 'reason') ||
          getString(metadata, 'reason') ||
          'No reason provided',
        paymentsPageUrl:
          getString(payload, 'paymentsPageUrl') ||
          getString(payload, 'payments_page_url') ||
          undefined,
        brand: asRecord(payload.brand) ?? undefined,
      });
    });
  }

  @EventPattern('payment.reminder')
  async handlePaymentReminder(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent('payment.reminder', payload, context, async () => {
      this.logger.log(
        `Received payment.reminder event: ${JSON.stringify(summarizeEventPayload(payload))}`,
      );

      const email = getString(payload, 'email');
      if (!email) return;

      const metadata = asRecord(payload.metadata);
      await this.emailService.sendPaymentReminderEmail(email, {
        name:
          getString(payload, 'customer_name') ||
          getString(metadata, 'customer_name') ||
          'Participant',
        amount: getNumber(payload, 'amount'),
        currency: getString(payload, 'currency') || 'IDR',
        orderId:
          getString(payload, 'order_id') ||
          getString(payload, 'invoice_id') ||
          getString(metadata, 'invoice_id') ||
          'unknown-invoice',
        paymentsPageUrl:
          getString(payload, 'paymentsPageUrl') ||
          getString(payload, 'payments_page_url') ||
          undefined,
      });
    });
  }

  @EventPattern('application.submission_reminder')
  async handleSubmissionReminder(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'application.submission_reminder',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received application.submission_reminder event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        if (!email) return;

        const metadata = asRecord(payload.metadata);
        await this.emailService.sendSubmissionReminderEmail(email, {
          name:
            getString(payload, 'customer_name') ||
            getString(metadata, 'customer_name') ||
            'Participant',
          program: getString(payload, 'program') || getString(metadata, 'program'),
          brandId: getString(payload, 'brandId'),
          programId: getString(payload, 'programId'),
          deadline: getString(payload, 'deadline'),
          daysRemaining:
            getNumber(payload, 'daysRemaining') ||
            getNumber(metadata, 'reminder_offset'),
          submissionPageUrl:
            getString(payload, 'submissionPageUrl') ||
            getString(payload, 'submission_page_url') ||
            undefined,
          brand: asRecord(payload.brand) ?? undefined,
        });
      },
    );
  }

  @EventPattern('ops.pricing_tier_coverage_alert')
  async handlePricingTierCoverageAlert(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'ops.pricing_tier_coverage_alert',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received ops.pricing_tier_coverage_alert event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const recipients = getStringArray(payload, 'recipients');
        if (recipients.length === 0) return;

        const programs = getPricingTierAlertPrograms(payload, 'programs');
        if (programs.length === 0) return;

        // One ops digest to every recipient; per-recipient errors are caught
        // and logged rather than thrown so one bad address doesn't nack the
        // whole message and cause the rest to be retried or skipped (same
        // reasoning as the loa.batch.released fan-out above).
        for (const recipient of recipients) {
          try {
            await this.emailService.sendPricingTierCoverageAlertEmail(recipient, { programs });
          } catch (error) {
            this.logger.error(
              `[pricing-tier-coverage-alert] failed to send to=${maskEmail(recipient)}`,
              error instanceof Error ? error.stack : String(error),
            );
          }
        }
      },
    );
  }

  @EventPattern('readiness.regression.detected')
  async handleReadinessRegression(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'readiness.regression.detected',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received readiness.regression.detected event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const subjectId = getString(payload, 'subjectId');
        const newBlockers = getReadinessRegressionBlockers(payload, 'newBlockers');
        // Nothing to alert on without a subject or any new blocker — the API
        // only emits this event when both are present, but this handler
        // does not trust that.
        if (!subjectId || newBlockers.length === 0) return;

        const brandId = getString(payload, 'brandId') || '';
        await this.emailService.sendReadinessRegressionDigest({
          subjectType: getString(payload, 'subjectType') || 'program',
          subjectId,
          programName: getString(payload, 'programName') || subjectId,
          brandId,
          // Falls back to the id (never "undefined" in the email) if the
          // API's join failed to produce a name for some reason.
          brandName: getString(payload, 'brandName') || brandId || 'unknown brand',
          newBlockers,
        });
      },
    );
  }

  @EventPattern('payment.issue_alternative')
  async handlePaymentIssueAlternative(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'payment.issue_alternative',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received payment.issue_alternative event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        if (!email) return;

        const metadata = asRecord(payload.metadata);
        await this.emailService.sendPaymentIssueAlternativeEmail(email, {
          name:
            getString(payload, 'customer_name') ||
            getString(metadata, 'customer_name') ||
            'Participant',
          programName:
            getString(payload, 'program') ||
            getString(metadata, 'program') ||
            undefined,
          paymentUrl:
            getString(payload, 'paymentsPageUrl') ||
            getString(payload, 'payments_page_url') ||
            undefined,
          brand: asRecord(payload.brand) ?? undefined,
          brandId: getString(payload, 'brandId'),
          programId: getString(payload, 'programId'),
          orderId:
            getString(payload, 'order_id') ||
            getString(payload, 'invoice_id') ||
            getString(metadata, 'invoice_id') ||
            'unknown-invoice',
          amount: getNumber(payload, 'amount'),
          currency: getString(payload, 'currency') || 'IDR',
        });
      },
    );
  }

  @EventPattern('payment.cancelled')
  handlePaymentCancelled(@Ctx() context: RmqContext) {
    this.acknowledgeMessage(context, 'payment.cancelled', 'skipped');
  }

  @EventPattern('notification.payment_refunded')
  async handlePaymentRefunded(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent('payment.refunded', payload, context, async () => {
      this.logger.log(
        `Received payment.refunded event: ${JSON.stringify(summarizeEventPayload(payload))}`,
      );

      const email = getString(payload, 'email');
      if (!email) return;

      const metadata = asRecord(payload.metadata);
      await this.emailService.sendPaymentRefundedEmail(email, {
        name:
          getString(metadata, 'customer_name') ||
          getString(payload, 'customer_name') ||
          'Customer',
        amount: getNumber(payload, 'amount'),
        currency: getString(payload, 'currency') || 'IDR',
        orderId:
          getString(payload, 'order_id') ||
          getString(payload, 'payment_id') ||
          'unknown-order',
        description: 'Refund for services',
        brand: payload.brand ?? undefined,
      });
    });
  }

  @EventPattern('user.registered')
  async handleUserRegistered(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent('user.registered', payload, context, async () => {
      this.logger.log(
        `Received user.registered event: ${JSON.stringify(summarizeEventPayload(payload))}`,
      );

      const email = getString(payload, 'email');
      if (!email) return;

      await this.emailService.sendWelcomeEmail(
        email,
        getString(payload, 'first_name') ||
          getString(payload, 'name') ||
          'there',
        payload.brand,
      );
    });
  }

  @EventPattern('user.forgot-password')
  async handleForgotPassword(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'user.forgot-password',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received user.forgot-password event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        const token = getString(payload, 'token');
        if (!email || !token) return;

        await this.emailService.sendForgotPasswordEmail(
          email,
          getString(payload, 'name') || 'there',
          token,
          payload.brand,
        );
      },
    );
  }

  // Routing key is covered by the existing 'user.#' binding in main.ts.
  @EventPattern('user.admin-password-link')
  async handleAdminPasswordLink(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'user.admin-password-link',
      payload,
      context,
      async () => {
        // Deliberately no payload dump: it carries the raw single-use token.
        this.logger.log('Received user.admin-password-link event');

        const email = getString(payload, 'email');
        const token = getString(payload, 'token');
        if (!email || !token) return;

        await this.emailService.sendAdminPasswordLinkEmail(email, {
          name: getString(payload, 'name') || 'there',
          token,
          kind: getString(payload, 'kind') === 'reset' ? 'reset' : 'invite',
          roleName: getString(payload, 'roleName') || undefined,
          expiresInHours:
            typeof payload.expiresInHours === 'number' ? payload.expiresInHours : undefined,
          selfRequested: payload.selfRequested === true,
          brand: payload.brand ?? { name: 'YBB Platform' },
        });
      },
    );
  }

  @EventPattern('user.verify-email')
  async handleVerifyEmail(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent('user.verify-email', payload, context, async () => {
      this.logger.log('Received user.verify-email event START processing');
      this.logger.log(
        `Event Data: ${JSON.stringify(summarizeEventPayload(payload))}`,
      );

      const email = getString(payload, 'email');
      const token = getString(payload, 'token');
      if (!email || !token) {
        this.logger.warn(
          'Invalid data received for user.verify-email: Missing email or token',
        );
        return;
      }

      this.logger.log(
        `Calling emailService.sendVerificationEmail for ${maskEmail(email)}`,
      );
      await this.emailService.sendVerificationEmail(
        email,
        getString(payload, 'name') || 'there',
        token,
        payload.brand,
      );
      this.logger.log(
        `Email service returned successfully for ${maskEmail(email)}`,
      );
      this.logger.log('Received user.verify-email event FINISHED processing');
    });
  }

  // No email: verify-email already emits user.registered in the same request,
  // whose Welcome email is the confirmation. The event stays for audit/reporting.
  @EventPattern('user.email-verified')
  handleEmailVerified(@Ctx() context: RmqContext) {
    this.acknowledgeMessage(context, 'user.email-verified', 'skipped');
  }

  @EventPattern('user.account-deletion-requested')
  async handleAccountDeletionRequested(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'user.account-deletion-requested',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received user.account-deletion-requested event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        const cancelUrl = getString(payload, 'cancelUrl');
        const scheduledDeletionDate = getString(payload, 'scheduledDeletionDate');
        if (!email || !cancelUrl || !scheduledDeletionDate) return;

        await this.emailService.sendAccountDeletionRequestedEmail(
          email,
          getString(payload, 'name') || 'there',
          cancelUrl,
          scheduledDeletionDate,
          payload.brand,
        );
      },
    );
  }

  @EventPattern('user.account-deletion-reminder')
  async handleAccountDeletionReminder(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'user.account-deletion-reminder',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received user.account-deletion-reminder event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        const cancelUrl = getString(payload, 'cancelUrl');
        const scheduledDeletionDate = getString(payload, 'scheduledDeletionDate');
        if (!email || !cancelUrl || !scheduledDeletionDate) return;

        await this.emailService.sendAccountDeletionReminderEmail(
          email,
          getString(payload, 'name') || 'there',
          cancelUrl,
          scheduledDeletionDate,
          payload.brand,
        );
      },
    );
  }

  @EventPattern('user.account-deletion-cancelled')
  async handleAccountDeletionCancelled(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'user.account-deletion-cancelled',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received user.account-deletion-cancelled event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        if (!email) return;

        await this.emailService.sendAccountDeletionCancelledEmail(
          email,
          getString(payload, 'name') || 'there',
          payload.brand,
        );
      },
    );
  }

  // Emitted by the purge job BEFORE it anonymises the account - by the time
  // this is consumed, the account's own row may already be anonymised too
  // (the two run independently), which is fine: everything this handler
  // needs travels in the event payload itself, not a DB lookup.
  @EventPattern('user.account-deletion-completed')
  async handleAccountDeletionCompleted(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'user.account-deletion-completed',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received user.account-deletion-completed event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        if (!email) return;

        await this.emailService.sendAccountDeletionCompletedEmail(
          email,
          getString(payload, 'name') || 'there',
          payload.brand,
        );
      },
    );
  }

  @EventPattern('support.ticket.created')
  async handleSupportTicketCreated(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'support.ticket.created',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received support.ticket.created event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        if (!email) return;
        await this.emailService.sendSupportTicketCreatedEmail(email, payload);
      },
    );
  }

  @EventPattern('support.ticket.replied')
  async handleSupportTicketReplied(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'support.ticket.replied',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received support.ticket.replied event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        const actorRole = getString(payload, 'actorRole');
        if (actorRole !== 'admin' || !email) return;
        await this.emailService.sendSupportTicketReplyEmail(email, payload);
      },
    );
  }

  @EventPattern('notification.ambassador_created')
  async handleAmbassadorCreated(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'notification.ambassador_created',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received notification.ambassador_created event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        if (!email) return;

        await this.emailService.sendAmbassadorWelcomeEmail(email, {
          name: getString(payload, 'name') || 'Ambassador',
          referralCode: getString(payload, 'referralCode') || '',
          loginUrl: getString(payload, 'loginUrl') || '#',
          brand: payload.brand ?? undefined,
        });
      },
    );
  }

  @EventPattern('loa.batch.released')
  async handleLoaBatchReleased(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'loa.batch.released',
      payload,
      context,
      async (dedupeKey) => {
        this.logger.log(
          `Received loa.batch.released event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const batchId = getString(payload, 'batchId');
        const programId = getString(payload, 'programId');
        const programName = getString(payload, 'programName');
        const recipients = getLoaRecipients(payload, 'recipients');
        if (recipients.length === 0) return;

        // Batch-level brand (one release batch = one program = one brand),
        // same shape as the payment-event handlers above. Used by
        // resolveDocumentsUrl() to link the "Download Your Invitation
        // Letter" button at the brand's own portal instead of a hardcoded
        // fallback.
        const rawBrand = asRecord(payload.brand);
        const brand = payload.brand
          ? {
              name: getString(rawBrand, 'name'),
              websiteUrl: getString(rawBrand, 'websiteUrl') ?? null,
            }
          : undefined;

        // Per-recipient errors are caught and logged rather than thrown: this
        // event carries the whole batch as one message, so throwing would
        // nack the entire message and resend to every recipient who already
        // succeeded on the retry. Best-effort per recipient avoids that.
        //
        // Each outcome is also collected and reported back to the API
        // (which owns the database) so failures are not log-only: container
        // logs retain ~2 days while batches are released weeks apart.
        //
        // Outcomes are recorded per recipient in Redis (sendOncePerRecipient),
        // so a redelivered batch resumes with the recipients not yet sent to.
        const results: LoaSendResult[] = [];

        for (const recipient of recipients) {
          const result = await this.sendOncePerRecipient(
            dedupeKey,
            recipient,
            // EmailService is untyped at this boundary; the helper narrows the
            // transport's response shape rather than trusting it.
            () =>
              this.emailService.sendLoaReadyEmail(recipient.email, {
                name: recipient.fullName || 'Participant',
                program: programName,
                programId,
                brand,
              }),
            (error) =>
              this.logger.error(
                `[loa-batch] failed to send LOA-ready email batch=${batchId} to=${maskEmail(recipient.email)}`,
                error instanceof Error ? error.stack : String(error),
              ),
          );
          if (result) results.push(result);
        }

        await this.reportLoaSendResults(batchId, programId, results);
      },
    );
  }

  /**
   * Best-effort reporting: the audit trail exists to explain the send, so a
   * failure to publish it must never fail the send or nack the message —
   * every email above has already gone out by this point. A publish failure
   * leaves the API's rows in `pending`, which reads as "outcome unknown"
   * rather than falsely as "sent". (A consumer killed before it publishes
   * has its recipients reported by the redelivery, which replays them from
   * their recorded outcomes.)
   */
  private async reportLoaSendResults(
    batchId: string | undefined,
    programId: string | undefined,
    results: LoaSendResult[],
  ): Promise<void> {
    // participantId is what the API matches rows on; a payload from an older
    // API build won't carry it and there is nothing to correlate.
    const reportable = results.filter((result) => result.participantId);
    if (!batchId || !programId || reportable.length === 0) {
      return;
    }

    try {
      await this.producer.emit('loa.batch.send_result', {
        batchId,
        programId,
        results: reportable,
      });
    } catch (error) {
      this.logger.error(
        `[loa-batch] failed to publish loa.batch.send_result for batch=${batchId} (${reportable.length} results)`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * Admin-drafted, admin-scheduled reminder to a computed audience of
   * participants (today: everyone in a program who still owes the registration
   * fee). The API decided WHO and WHEN; this only renders and delivers.
   *
   * Subject and body arrive ONCE as token templates rather than pre-rendered
   * per recipient — a two-paragraph body times a few thousand recipients would
   * otherwise put megabytes on the wire. Substitution happens here, per
   * recipient, via the mirror of the API's reminder-message-tokens util.
   */
  @EventPattern('reminder.participant.dispatch')
  async handleParticipantReminderDispatch(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'reminder.participant.dispatch',
      payload,
      context,
      async (dedupeKey) => {
        this.logger.log(
          `Received reminder.participant.dispatch event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const reminderId = getString(payload, 'reminderId');
        const programId = getString(payload, 'programId');
        const programName = getString(payload, 'programName') ?? '';
        const subject = getString(payload, 'subject');
        const body = getString(payload, 'body');
        const paymentsUrl = getString(payload, 'paymentsUrl');
        // Old API payloads carry none of these: plain text, fallback allowed.
        const bodyFormat = payload.bodyFormat === 'html' ? 'html' : 'text';
        const replyTo = getString(payload, 'replyTo');
        const allowFallback =
          payload.allowFallback === false ? false : undefined;
        const footerReason = getString(payload, 'footerReason');
        const recipients = getParticipantReminderRecipients(
          payload,
          'recipients',
        );

        // An admin cannot save an empty subject or body, so a payload missing
        // either is malformed rather than merely empty — dropping it is right,
        // and the API's rows stay `pending` ("outcome unknown") rather than
        // falsely reading as sent.
        if (!subject || !body || recipients.length === 0) {
          this.logger.warn(
            `[participant-reminder] ignoring dispatch reminder=${reminderId ?? 'missing'} ` +
              `recipients=${recipients.length} hasSubject=${Boolean(subject)} hasBody=${Boolean(body)}`,
          );
          return;
        }

        const rawBrand = asRecord(payload.brand);
        const brand = payload.brand
          ? {
              name: getString(rawBrand, 'name'),
              websiteUrl: getString(rawBrand, 'websiteUrl') ?? null,
              primaryColor: getString(rawBrand, 'primaryColor') ?? null,
              logoUrl: getString(rawBrand, 'logoUrl') ?? null,
            }
          : undefined;
        const brandId = getString(payload, 'brandId');

        // Per-recipient errors are caught and logged rather than thrown: this
        // event carries the whole audience as one message, so throwing would
        // nack it and re-mail everyone who already succeeded on the retry.
        // Best-effort per recipient avoids that — one bad address must not
        // cost the rest. Outcomes are recorded per recipient in Redis
        // (sendOncePerRecipient), so a redelivered message resumes with the
        // recipients not yet sent to.
        const results: ParticipantReminderSendResult[] = [];

        // The send-once record is keyed on the reminder, not on this message:
        // the API sends differently sized batches per tick, so the same person
        // can arrive in more than one batch (crash-republish) and must still be
        // mailed once. A person already sent reports `sent` again from the
        // stored record, so their API row never stays `pending`.
        // TTL is the idempotency default (24h), refreshed when the send is
        // recorded: a 20k drip (~100 min) is well inside it.
        // ponytail: a payload without reminderId (old API) keys on the message.
        // ponytail: keys written before this keying (per-message) are not read, so deploy
        // only while no participant email is `sending`.
        const recipientKeyPrefix = reminderId
          ? `notification:idempotency:participant-reminder:${reminderId}`
          : dedupeKey;

        for (const recipient of recipients) {
          const result = await this.sendOncePerRecipient(
            recipientKeyPrefix,
            recipient,
            () =>
              this.emailService.sendParticipantReminderEmail(recipient.email, {
                subject,
                body,
                bodyFormat,
                participantName: recipient.fullName || 'Participant',
                programName,
                paymentsUrl,
                replyTo,
                allowFallback,
                footerReason,
                brand,
                brandId,
                programId,
              }),
            (error) =>
              this.logger.error(
                `[participant-reminder] failed to send reminder=${reminderId} to=${maskEmail(recipient.email)}`,
                error instanceof Error ? error.stack : String(error),
              ),
          );
          if (result) results.push(result);
        }

        await this.reportParticipantReminderResults(
          reminderId,
          programId,
          results,
        );
      },
    );
  }

  /**
   * Best-effort reporting, exactly like reportLoaSendResults: every email has
   * already gone out by this point, so a failure to publish the audit trail
   * must never fail the send or nack the message. A publish failure leaves the
   * API's rows in `pending`, which reads as "outcome unknown" rather than
   * falsely as "sent".
   */
  private async reportParticipantReminderResults(
    reminderId: string | undefined,
    programId: string | undefined,
    results: ParticipantReminderSendResult[],
  ): Promise<void> {
    const reportable = results.filter((result) => result.participantId);
    if (!reminderId || !programId || reportable.length === 0) {
      return;
    }

    try {
      await this.producer.emit('reminder.participant.send_result', {
        reminderId,
        programId,
        results: reportable,
      });
    } catch (error) {
      this.logger.error(
        `[participant-reminder] failed to publish reminder.participant.send_result for reminder=${reminderId} (${reportable.length} results)`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  @EventPattern('support.ticket.status-updated')
  async handleSupportTicketStatusUpdated(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ) {
    const payload = asRecord(data);
    await this.processEvent(
      'support.ticket.status-updated',
      payload,
      context,
      async () => {
        this.logger.log(
          `Received support.ticket.status-updated event: ${JSON.stringify(summarizeEventPayload(payload))}`,
        );

        const email = getString(payload, 'email');
        if (!email) return;
        await this.emailService.sendSupportTicketStatusUpdatedEmail(
          email,
          payload,
        );
      },
    );
  }

  private async processEvent(
    eventType: string,
    data: EventPayload,
    context: RmqContext,
    processor: (dedupeKey: string) => Promise<void>,
  ): Promise<void> {
    const dedupeKey = await this.canProcess(eventType, data, context);
    if (dedupeKey === null) {
      this.acknowledgeMessage(context, eventType, 'skipped');
      return;
    }

    try {
      await processor(dedupeKey);
    } catch (error) {
      this.logger.error(
        `[notification-retry] processing failed event=${eventType}; routing to retry queue`,
        error instanceof Error ? error.stack : String(error),
      );
      // Free the key, else the DLX retry of this same message is deduped and dropped.
      // ponytail: other handlers that sent some emails before failing resend them on retry; a duplicate beats a silent drop. (Fan-out handlers resume from their per-recipient records.)
      await this.idempotencyService.release(dedupeKey);
      this.rejectForRetry(context, eventType);
      return;
    }
    // Outside the try: an ack failure after a successful send must not release the key and resend.
    // (If the ack failed because the channel died, the broker redelivers the message and
    // canProcess reprocesses it once - see the redelivery branch there.)
    this.acknowledgeMessage(context, eventType, 'processed');
  }

  /**
   * Sends one fan-out recipient at most once per message, recording the
   * outcome in Redis so a reprocessed (redelivered) message resumes instead of
   * re-mailing. Returns the result to report, or null when another live
   * handler in this process owns the recipient and will report it itself.
   * ponytail: a process killed after the email left but before markRecipientSent
   * lands re-mails that one recipient on takeover; a duplicate beats a drop.
   */
  private async sendOncePerRecipient(
    keyPrefix: string,
    recipient: { participantId: string; email: string },
    send: () => Promise<unknown>,
    logFailure: (error: unknown) => void,
  ): Promise<{
    participantId: string;
    providerMessageId: string | null;
    error: string | null;
  } | null> {
    // Never the raw address: keys show up in Redis tooling and logs.
    const recipientId =
      recipient.participantId ||
      createHash('sha256')
        .update(recipient.email.toLowerCase())
        .digest('hex')
        .slice(0, 24);
    const key = `${keyPrefix}:recipient:${recipientId}`;

    const claim = await this.idempotencyService.claimRecipient(key);
    if (claim.state === 'in_progress') return null;
    if (claim.state === 'unknown') {
      // Skipped, not re-sent, and reported failed again so the admin still sees it.
      return {
        participantId: recipient.participantId,
        providerMessageId: null,
        error: DELIVERY_UNKNOWN_MESSAGE,
      };
    }
    if (claim.state === 'sent') {
      return {
        participantId: recipient.participantId,
        providerMessageId: claim.providerMessageId,
        error: null,
      };
    }

    try {
      const providerMessageId = extractProviderMessageId(await send());
      await this.idempotencyService.markRecipientSent(key, providerMessageId);
      return {
        participantId: recipient.participantId,
        providerMessageId,
        error: null,
      };
    } catch (error) {
      logFailure(error);
      if (error instanceof DeliveryUnknownError) {
        // The mail may be out: keep the key so nothing re-sends it.
        await this.idempotencyService.markRecipientUnknown(key);
        return {
          participantId: recipient.participantId,
          providerMessageId: null,
          error: DELIVERY_UNKNOWN_MESSAGE,
        };
      }
      // Free the recipient so a later reprocessing retries them.
      await this.idempotencyService.release(key);
      return {
        participantId: recipient.participantId,
        providerMessageId: null,
        error: truncateSendError(
          error instanceof Error ? error.message : String(error),
        ),
      };
    }
  }

  private acknowledgeMessage(
    context: RmqContext,
    eventType: string,
    reason: 'processed' | 'skipped',
  ) {
    const message = context.getMessage();
    const channel = context.getChannelRef() as RabbitChannel | undefined;
    if (!message || !channel) {
      this.logger.error(
        `[notification-ack] unable to ack event=${eventType} reason=${reason}`,
      );
      return;
    }

    channel.ack(message);
  }

  private rejectForRetry(context: RmqContext, eventType: string) {
    const message = context.getMessage();
    const channel = context.getChannelRef() as RabbitChannel | undefined;
    if (!message || !channel) {
      this.logger.error(
        `[notification-retry] unable to nack event=${eventType}; message or channel missing`,
      );
      return;
    }

    // requeue=false delegates retry scheduling to notification_queue.retry via DLX.
    channel.nack(message, false, false);
  }

  private async canProcess(
    eventType: string,
    data: EventPayload,
    context: RmqContext,
  ): Promise<string | null> {
    if (this.moveToDlqWhenRetryExhausted(eventType, context)) {
      return null;
    }

    const message = context.getMessage();
    const messageProperties = asRecord(
      (message as { properties?: unknown } | undefined)?.properties,
    );
    const decision = await this.idempotencyService.shouldProcess(
      eventType,
      data,
      {
        messageId: getString(messageProperties, 'messageId'),
        correlationId: getString(messageProperties, 'correlationId'),
      },
    );

    if (!decision.shouldProcess) {
      // The broker redelivers a message only when the consumer holding it went
      // away without acking - in practice a redeploy killing the process
      // mid-send. That consumer had already claimed the key, so here the key
      // means "started", not "sent": skipping would drop the email.
      // ponytail: a consumer that died (or lost its channel) after sending but
      // before acking gets its email sent twice; a duplicate beats a silent drop.
      if (
        (message as RmqMessage | undefined)?.fields?.redelivered &&
        (await this.idempotencyService.claimRedelivery(
          decision.dedupeKey,
          RESUMABLE_EVENTS.has(eventType) ? RESUMABLE_REDELIVERY_GRANTS : 1,
        ))
      ) {
        this.logger.warn(
          `[notification-idempotency] dedupe_hit=true processed=true event=${eventType} key=${abbreviateDedupeKey(decision.dedupeKey)} reason=redelivered`,
        );
        return decision.dedupeKey;
      }

      this.logger.warn(
        `[notification-idempotency] dedupe_hit=true processed=false event=${eventType} key=${abbreviateDedupeKey(decision.dedupeKey)}`,
      );
      return null;
    }

    this.logger.log(
      `[notification-idempotency] dedupe_hit=false processed=true event=${eventType} key=${abbreviateDedupeKey(decision.dedupeKey)} reason=${decision.reason}`,
    );

    if (decision.reason === 'fallback') {
      this.logger.warn(
        `[notification-idempotency] fallback processing event=${eventType} key=${abbreviateDedupeKey(decision.dedupeKey)}`,
      );
    }

    return decision.dedupeKey;
  }

  private moveToDlqWhenRetryExhausted(
    eventType: string,
    context: RmqContext,
  ): boolean {
    const message = context.getMessage() as RmqMessage | undefined;
    const headers = asRecord(message?.properties?.headers);
    const retryCount = getRejectedRetryCount(headers, this.notificationQueue);
    if (retryCount < this.maxRetryAttempts) {
      return false;
    }

    const channel = context.getChannelRef() as RabbitChannel | undefined;
    const content = message?.content;
    if (!message || !channel || !content) {
      this.logger.error(
        `[notification-retry] max retries reached but message could not be routed to DLQ event=${eventType}`,
      );
      return true;
    }

    const dlqName = `${this.notificationQueue}.dlq`;
    const existingHeaders = asRecord(message.properties?.headers);
    const dlqHeaders: Record<string, unknown> = {
      ...existingHeaders,
      'x-final-reason': 'retry-exhausted',
      'x-final-event-type': eventType,
      'x-final-retry-count': retryCount,
    };

    channel.sendToQueue(dlqName, content, {
      persistent: true,
      headers: dlqHeaders,
      messageId: message.properties?.messageId,
      correlationId: message.properties?.correlationId,
      contentType: message.properties?.contentType,
      contentEncoding: message.properties?.contentEncoding,
      deliveryMode: message.properties?.deliveryMode,
      priority: message.properties?.priority,
      expiration: message.properties?.expiration,
      timestamp: message.properties?.timestamp,
      type: message.properties?.type,
      userId: message.properties?.userId,
      appId: message.properties?.appId,
    });

    this.logger.error(
      `[notification-retry] moved to DLQ event=${eventType} queue=${dlqName} retries=${retryCount}`,
    );
    return true;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function getString(
  source: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = source[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function getNumber(source: Record<string, unknown>, key: string): number {
  const value = source[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function getArray(source: Record<string, unknown>, key: string): unknown[] {
  const value = source[key];
  return Array.isArray(value) ? value : [];
}

function getReceiptItems(
  source: Record<string, unknown>,
  key: string,
): ReceiptItem[] {
  const rawItems = getArray(source, key);
  const normalized: ReceiptItem[] = [];

  for (const rawItem of rawItems) {
    const item = asRecord(rawItem);
    const name = getString(item, 'name');
    if (!name) continue;

    normalized.push({
      name,
      quantity: Math.max(1, getNumber(item, 'quantity') || 1),
      price: Math.max(0, getNumber(item, 'price')),
    });
  }

  return normalized;
}

function getLoaRecipients(
  source: Record<string, unknown>,
  key: string,
): LoaRecipient[] {
  const rawRecipients = getArray(source, key);
  const normalized: LoaRecipient[] = [];

  for (const rawRecipient of rawRecipients) {
    const recipient = asRecord(rawRecipient);
    const email = getString(recipient, 'email');
    if (!email) continue;

    normalized.push({
      participantId: getString(recipient, 'participantId') || '',
      userId: getString(recipient, 'userId') || '',
      email,
      fullName: getString(recipient, 'fullName') || '',
    });
  }

  return normalized;
}

function getParticipantReminderRecipients(
  source: Record<string, unknown>,
  key: string,
): ParticipantReminderRecipient[] {
  const rawRecipients = getArray(source, key);
  const normalized: ParticipantReminderRecipient[] = [];

  for (const rawRecipient of rawRecipients) {
    const recipient = asRecord(rawRecipient);
    const email = getString(recipient, 'email');
    if (!email) continue;

    normalized.push({
      participantId: getString(recipient, 'participantId') || '',
      userId: getString(recipient, 'userId') || '',
      email,
      fullName: getString(recipient, 'fullName') || '',
    });
  }

  return normalized;
}

function truncateSendError(message: string): string {
  return message.length > MAX_SEND_ERROR_LENGTH
    ? `${message.slice(0, MAX_SEND_ERROR_LENGTH - 1)}\u2026`
    : message;
}

/**
 * EmailService.sendRawEmail returns the transport's own response verbatim:
 * a Resend `{ data: { id } }`, a nodemailer `{ messageId }`, or `undefined`
 * when no transporter is configured at all. Normalize those three shapes to
 * one nullable id rather than leaking the union into the event contract.
 */
function extractProviderMessageId(response: unknown): string | null {
  const record = asRecord(response);

  const resendId = getString(asRecord(record.data), 'id');
  if (resendId) return resendId;

  const nodemailerId = getString(record, 'messageId');
  if (nodemailerId) return nodemailerId;

  return null;
}

function getStringArray(source: Record<string, unknown>, key: string): string[] {
  return getArray(source, key).filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

function getReadinessRegressionBlockers(
  source: Record<string, unknown>,
  key: string,
): ReadinessRegressionBlocker[] {
  const normalized: ReadinessRegressionBlocker[] = [];
  for (const rawBlocker of getArray(source, key)) {
    const blocker = asRecord(rawBlocker);
    const ruleId = getString(blocker, 'ruleId');
    const title = getString(blocker, 'title');
    if (!ruleId || !title) continue;
    normalized.push({
      ruleId,
      title,
      symptom: getString(blocker, 'symptom') || '',
    });
  }
  return normalized;
}

function getPricingTierAlertPrograms(
  source: Record<string, unknown>,
  key: string,
): PricingTierAlertProgram[] {
  const rawPrograms = getArray(source, key);
  const normalized: PricingTierAlertProgram[] = [];

  for (const rawProgram of rawPrograms) {
    const program = asRecord(rawProgram);
    const programId = getString(program, 'programId');
    const programName = getString(program, 'programName');
    if (!programId || !programName) continue;

    const tiers: PricingTierAlertTier[] = [];
    for (const rawTier of getArray(program, 'tiers')) {
      const tier = asRecord(rawTier);
      const tierId = getString(tier, 'tierId');
      const tierName = getString(tier, 'tierName');
      const state = getString(tier, 'state');
      if (!tierId || !tierName || (state !== 'lapsed' && state !== 'expiring')) continue;

      tiers.push({
        tierId,
        tierName,
        state,
        sinceDate: getString(tier, 'sinceDate'),
        daysDark: getNumber(tier, 'daysDark'),
        coverageEndDate: getString(tier, 'coverageEndDate'),
      });
    }
    const uncoveredCategories = getArray(program, 'uncoveredCategories')
      .map((value) => (typeof value === 'string' ? value : ''))
      .filter((value) => value.length > 0);

    // A programme whose ONLY problem is an uncovered category has no
    // lapsed/expiring tier rows, so dropping on `tiers.length === 0` here is
    // what made the 2026-09-08 MEYS outage silent end to end: the API detected
    // it, emitted it, and this parser threw it away before anyone was emailed.
    if (tiers.length === 0 && uncoveredCategories.length === 0) continue;

    normalized.push({
      programId,
      programName,
      brandName: getString(program, 'brandName') || 'Unknown Brand',
      tiers,
      uncoveredCategories,
    });
  }

  return normalized;
}

function getRejectedRetryCount(
  headers: Record<string, unknown>,
  queueName: string,
): number {
  const xDeathRaw = headers['x-death'];
  if (!Array.isArray(xDeathRaw)) return 0;

  let retries = 0;
  for (const item of xDeathRaw) {
    const death = asRecord(item);
    const queue = getString(death, 'queue');
    const reason = getString(death, 'reason');
    if (queue !== queueName || reason !== 'rejected') continue;

    const countRaw = death.count;
    if (typeof countRaw === 'number' && Number.isFinite(countRaw)) {
      retries += Math.floor(countRaw);
      continue;
    }

    if (typeof countRaw === 'string' && countRaw.trim()) {
      const parsed = Number(countRaw);
      if (Number.isFinite(parsed)) {
        retries += Math.floor(parsed);
      }
    }
  }

  return retries;
}

function parsePositiveInt(
  value: string | undefined,
  defaultValue: number,
): number {
  if (!value) return defaultValue;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : defaultValue;
}
