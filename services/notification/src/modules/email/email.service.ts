import { Injectable, Logger } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import { ConfigService } from '@nestjs/config';
import * as hbs from 'handlebars';
import * as fs from 'fs';
import * as path from 'path';
import { Resend } from 'resend';
import { maskEmail } from '../../common/logging/safe-log';
import {
  sanitizeAndStyleEmailHtml,
} from '../../common/utils/email-html.sanitizer';
import {
  renderReminderSubjectTokens,
  renderReminderTokens,
} from '../../common/utils/reminder-message-tokens';
import { EmailTemplate } from '../../common/types/notification';
import {
  BodyProbe,
  DeliveryUnknownError,
  isDeliveryUnknown,
  trackBodyHandoff,
} from './delivery-unknown';

interface ManagedEmailTemplate {
  id: string;
  type: string;
  subject: string;
  body: string;
  brandId?: string | null;
  programId?: string | null;
  updatedAt?: string;
}

/**
 * Emails in flight at once: the size of the SMTP connection pool and the
 * RabbitMQ prefetch in main.ts, kept equal so neither waits on the other.
 * A pooled SES send takes about 0.7s from the VPS, so 8 connections reach
 * roughly 11/s before the rate cap below.
 */
export const EMAIL_SEND_CONCURRENCY = 8;

/** SES allows 14/s across the whole account, shared with the marketing sender. */
export const SMTP_MAX_MESSAGES_PER_SECOND = 10;

@Injectable()
export class EmailService {
  private transporter: nodemailer.Transporter;
  private resend: Resend;
  private resendQueue: Promise<unknown> = Promise.resolve();
  private readonly logger = new Logger(EmailService.name);
  private readonly templateCache = new Map<string, hbs.TemplateDelegate>();

  private readonly defaultThemePrimary = '#1D4ED8';

  constructor(private configService: ConfigService) {
    const resendKey = this.configService.get('RESEND_API_KEY');
    if (resendKey) {
      this.resend = new Resend(resendKey);
      this.logger.log('Resend client initialized');
    }
    // SMTP (SES in prod) is primary when configured; Resend becomes the fallback.
    if (this.configService.get('SMTP_HOST') || !resendKey) {
      this.createTransporter();
    }
    if (
      this.configService.get('SMTP_HOST') &&
      !this.configService.get('SMTP_FROM')
    ) {
      // SES rejects the unverified default sender, so every email would silently go via Resend.
      this.logger.error('SMTP_HOST is set but SMTP_FROM is empty');
    }
    this.registerPartials();
  }

  private registerPartials() {
    try {
      const layoutPath = path.join(__dirname, 'templates/layout.hbs');
      const layout = fs.readFileSync(layoutPath, 'utf8');
      hbs.registerPartial('layout', layout);
    } catch (error) {
      this.logger.warn('Failed to load layout template', error);
    }
  }

  private async createTransporter() {
    // Check if we have explicit SMTP config, otherwise use Ethereal for dev
    const smtpHost = this.configService.get('SMTP_HOST');

    if (!smtpHost && this.configService.get('NODE_ENV') !== 'production') {
      try {
        const testAccount = await nodemailer.createTestAccount();
        this.transporter = nodemailer.createTransport({
          host: 'smtp.ethereal.email',
          port: 587,
          secure: false,
          auth: {
            user: testAccount.user,
            pass: testAccount.pass,
          },
        });
        this.logger.log(`Ethereal Email initialized: ${testAccount.user}`);
      } catch (e) {
        this.logger.error('Failed to create Ethereal account', e);
      }
    } else {
      this.transporter = nodemailer.createTransport({
        host: smtpHost,
        port: Number(this.configService.get('SMTP_PORT')) || 587,
        secure: this.configService.get('SMTP_SECURE') === 'true',
        requireTLS: this.configService.get('SMTP_SECURE') !== 'true',
        // Reuse connections: a fresh TLS handshake per mail costs about 1s.
        pool: true,
        maxConnections: EMAIL_SEND_CONCURRENCY,
        rateDelta: 1000,
        rateLimit: SMTP_MAX_MESSAGES_PER_SECOND,
        // Fail fast so a hung SMTP connection falls back to Resend instead of
        // holding the consumer (nodemailer's default socket timeout is 10 min).
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 30_000,
        auth: {
          user: this.configService.get('SMTP_USER'),
          pass: this.configService.get('SMTP_PASS'),
        },
      });
      trackBodyHandoff(this.transporter);
    }
  }

  private normalizeHexColor(color: unknown): string | null {
    if (typeof color !== 'string') {
      return null;
    }

    const trimmed = color.trim();
    const match = trimmed.match(/^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);

    if (!match) {
      return null;
    }

    let hex = match[1];
    if (hex.length === 3) {
      hex = hex
        .split('')
        .map((char) => `${char}${char}`)
        .join('');
    }

    return `#${hex.toUpperCase()}`;
  }

  private hexToRgb(hex: string): { r: number; g: number; b: number } {
    const normalized = hex.replace('#', '');
    const r = parseInt(normalized.slice(0, 2), 16);
    const g = parseInt(normalized.slice(2, 4), 16);
    const b = parseInt(normalized.slice(4, 6), 16);

    return { r, g, b };
  }

  private rgbToHex(r: number, g: number, b: number): string {
    const channelToHex = (channel: number) => {
      const clamped = Math.max(0, Math.min(255, Math.round(channel)));
      return clamped.toString(16).padStart(2, '0').toUpperCase();
    };

    return `#${channelToHex(r)}${channelToHex(g)}${channelToHex(b)}`;
  }

  private mixHex(baseHex: string, targetHex: string, ratio: number): string {
    const base = this.hexToRgb(baseHex);
    const target = this.hexToRgb(targetHex);
    const safeRatio = Math.max(0, Math.min(1, ratio));

    return this.rgbToHex(
      base.r + (target.r - base.r) * safeRatio,
      base.g + (target.g - base.g) * safeRatio,
      base.b + (target.b - base.b) * safeRatio,
    );
  }

  private getReadableTextColor(backgroundHex: string): string {
    const { r, g, b } = this.hexToRgb(backgroundHex);
    const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    return luminance > 0.6 ? '#111827' : '#FFFFFF';
  }

  private buildTheme(brand?: any) {
    const colorCandidates = [
      brand?.primaryColor,
      brand?.theme?.primaryColor,
      brand?.settings?.primaryColor,
      brand?.metadata?.primaryColor,
      brand?.metadata?.theme?.primaryColor,
    ];

    let resolvedPrimary: string | null = null;
    for (const candidate of colorCandidates) {
      const normalized = this.normalizeHexColor(candidate);
      if (normalized) {
        resolvedPrimary = normalized;
        break;
      }
    }

    const primary = resolvedPrimary ?? this.defaultThemePrimary;

    return {
      primary,
      primaryDark: this.mixHex(primary, '#000000', 0.25),
      primarySoft: this.mixHex(primary, '#FFFFFF', 0.86),
      primaryMuted: this.mixHex(primary, '#FFFFFF', 0.93),
      border: this.mixHex(primary, '#FFFFFF', 0.76),
      onPrimary: this.getReadableTextColor(primary),
    };
  }

  private enrichTemplateData(data: any) {
    const safeData = data && typeof data === 'object' ? data : {};
    const theme = this.buildTheme(safeData.brand);

    const brand =
      safeData.brand && typeof safeData.brand === 'object'
        ? {
            ...safeData.brand,
            primaryColor:
              this.normalizeHexColor(safeData.brand.primaryColor) ??
              theme.primary,
          }
        : safeData.brand;

    // Hide the program label when it merely restates the brand name
    // (e.g. brand "China Youth Summit" + program "China Youth Summit 2026") —
    // the header already shows the brand, so the program line would be redundant.
    const brandName = typeof brand?.name === 'string' ? brand.name.trim() : '';
    const programName =
      typeof safeData.program === 'string' ? safeData.program.trim() : '';
    const program =
      programName &&
      brandName &&
      programName.toLowerCase().startsWith(brandName.toLowerCase())
        ? undefined
        : safeData.program;

    return {
      ...safeData,
      program,
      brand,
      theme,
    };
  }

  private getTemplateApiBaseUrl(): string | null {
    const candidates = [
      this.configService.get<string>('API_INTERNAL_URL'),
      this.configService.get<string>('API_URL'),
    ];

    for (const candidate of candidates) {
      if (candidate?.trim()) {
        return candidate.replace(/\/$/, '');
      }
    }

    return null;
  }

  private buildTemplateResolveHeaders(): Record<string, string> {
    const internalKey = this.configService
      .get<string>('NOTIFICATION_SERVICE_INTERNAL_KEY', '')
      .trim();

    return internalKey ? { Authorization: `Bearer ${internalKey}` } : {};
  }

  private extractBrandId(data: any): string | undefined {
    const candidates = [data?.brandId, data?.brand?.id];
    return candidates.find(
      (value): value is string =>
        typeof value === 'string' && value.trim().length > 0,
    );
  }

  private extractProgramId(data: any): string | undefined {
    const candidates = [data?.programId, data?.program?.id];
    return candidates.find(
      (value): value is string =>
        typeof value === 'string' && value.trim().length > 0,
    );
  }

  private compileStringTemplate(source: string, data: any): string {
    const templateData = this.enrichTemplateData(data);
    return hbs.compile(source)(templateData);
  }

  private renderBodyWithLayout(body: string, data: any): string {
    const layoutPath = path.join(__dirname, 'templates/layout.hbs');
    if (fs.existsSync(layoutPath)) {
      const layoutTemplate = fs.readFileSync(layoutPath, 'utf8');
      const layoutCompiled = hbs.compile(layoutTemplate);
      return layoutCompiled({ ...data, body, year: new Date().getFullYear() });
    }

    return body;
  }

  private renderManagedTemplateBody(source: string, data: any): string {
    const templateData = this.enrichTemplateData(data);
    const body = hbs.compile(source)(templateData);
    return this.renderBodyWithLayout(body, templateData);
  }

  private async fetchManagedTemplate(
    type: string,
    data: any,
  ): Promise<ManagedEmailTemplate | null> {
    const baseUrl = this.getTemplateApiBaseUrl();
    if (!baseUrl) {
      return null;
    }

    const params = new URLSearchParams({ type });
    const brandId = this.extractBrandId(data);
    const programId = this.extractProgramId(data);

    if (brandId) {
      params.set('brandId', brandId);
    }
    if (programId) {
      params.set('programId', programId);
    }

    try {
      const response = await fetch(
        `${baseUrl}/internal/email-templates/resolve?${params.toString()}`,
        {
          method: 'GET',
          headers: this.buildTemplateResolveHeaders(),
        },
      );

      if (response.status === 404) {
        return null;
      }

      if (!response.ok) {
        this.logger.warn(
          `Template lookup failed for ${type}: ${response.status} ${response.statusText}`,
        );
        return null;
      }

      const payload = (await response.json()) as ManagedEmailTemplate | null;
      if (!payload || typeof payload !== 'object') {
        return null;
      }

      return payload;
    } catch (error) {
      this.logger.warn(
        `Managed template lookup failed for ${type}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  private async resolveEmailContent(options: {
    type: string;
    fallbackTemplateName: string;
    fallbackSubject: string;
    data: any;
  }): Promise<{ subject: string; html: string }> {
    const managedTemplate = await this.fetchManagedTemplate(
      options.type,
      options.data,
    );

    if (managedTemplate?.body?.trim() && managedTemplate.subject?.trim()) {
      return {
        subject: this.compileStringTemplate(
          managedTemplate.subject,
          options.data,
        ),
        html: this.renderManagedTemplateBody(
          managedTemplate.body,
          options.data,
        ),
      };
    }

    return {
      subject: options.fallbackSubject,
      html: await this.compileTemplate(
        options.fallbackTemplateName,
        options.data,
      ),
    };
  }

  private async compileTemplate(
    templateName: string,
    data: any,
  ): Promise<string> {
    const templateData = this.enrichTemplateData(data);

    // Check cache first
    const cached = this.templateCache.get(templateName);
    if (cached) {
      return this.renderWithLayout(cached, templateData);
    }

    const filePath = path.join(__dirname, 'templates', `${templateName}.hbs`);

    try {
      // Read file asynchronously
      const template = await fs.promises.readFile(filePath, 'utf8');

      // Compile the template
      const compiled = hbs.compile(template);

      // Cache the compiled template
      this.templateCache.set(templateName, compiled);

      return this.renderWithLayout(compiled, templateData);
    } catch (error) {
      this.logger.error(
        `Failed to load template: ${templateName} from ${filePath}`,
        error,
      );
      throw error;
    }
  }

  private renderWithLayout(
    compiledTemplate: hbs.TemplateDelegate,
    data: any,
  ): string {
    return this.renderBodyWithLayout(compiledTemplate(data), data);
  }

  async sendEmail(to: string, subject: string, html: string) {
    return this.sendRawEmail(to, subject, html);
  }

  async sendRawEmail(
    to: string,
    subject: string,
    html: string,
    attachments?: any[],
    options?: { replyTo?: string; allowFallback?: boolean },
  ) {
    const replyTo = options?.replyTo;
    this.logger.log(
      `[sendRawEmail] Attempting email delivery to=${maskEmail(to)}, subjectLength=${subject.length}`,
    );

    if (this.transporter) {
      try {
        return await this.sendViaSmtp(to, subject, html, attachments, replyTo);
      } catch (error) {
        // Participant emails must not risk a duplicate: SES-only, the caller retries.
        if (!this.resend || options?.allowFallback === false) throw error;
        // ponytail: an SMTP timeout after SES accepted the mail resends via Resend; a duplicate beats a drop.
        this.logger.warn(
          `[sendRawEmail] SMTP failed, falling back to Resend: ${error.message}`,
        );
      }
    }

    if (this.resend) {
      return this.sendViaResend(to, subject, html, attachments, replyTo);
    }

    // Dev without SMTP_HOST: the Ethereal transporter is created async.
    await this.createTransporter();
    if (!this.transporter) {
      this.logger.warn(
        `Email not sent (no transporter): subjectLength=${subject.length} to ${maskEmail(to)}`,
      );
      return;
    }
    return this.sendViaSmtp(to, subject, html, attachments, replyTo);
  }

  // Resend rate-limits per second and the consumer now runs in parallel, so
  // Resend sends stay one at a time, as they were when the consumer was serial.
  private sendViaResend(
    to: string,
    subject: string,
    html: string,
    attachments?: any[],
    replyTo?: string,
  ) {
    const send = this.resendQueue.then(() =>
      this.sendOneViaResend(to, subject, html, attachments, replyTo),
    );
    this.resendQueue = send.catch(() => undefined);
    return send;
  }

  private async sendOneViaResend(
    to: string,
    subject: string,
    html: string,
    attachments?: any[],
    replyTo?: string,
  ) {
    try {
      const fromAddress =
        this.configService.get('RESEND_FROM') || 'onboarding@resend.dev';

      this.logger.log(`[sendRawEmail] Sending via Resend from=${fromAddress}`);

      const response = await this.resend.emails.send({
        from: fromAddress,
        to: to,
        subject: subject,
        html: html,
        attachments: attachments,
        replyTo,
      });

      if (response.error) {
        this.logger.error(
          `Resend API Error: ${JSON.stringify(response.error)}`,
        );
        throw new Error(response.error.message);
      }

      this.logger.log(
        `Email sent via Resend. id=${response.data?.id ?? 'unknown'}`,
      );
      return response;
    } catch (error) {
      this.logger.error(
        `Failed to send email via Resend to ${maskEmail(to)}: ${error.message}`,
        error.stack,
      );
      throw error;
    }
  }

  private async sendViaSmtp(
    to: string,
    subject: string,
    html: string,
    attachments?: any[],
    replyTo?: string,
  ) {
    const deliveryProbe: BodyProbe = {};
    try {
      const info = await this.transporter.sendMail({
        // Not a nodemailer option: read back by the trackBodyHandoff() plugin.
        deliveryProbe,
        from:
          this.configService.get('SMTP_FROM') ||
          '"YBB Notification" <no-reply@ybb.com>',
        to,
        subject,
        html,
        attachments,
        replyTo,
      } as nodemailer.SendMailOptions);

      this.logger.log(`Email sent via SMTP: ${info.messageId}`);
      if (
        this.configService.get('NODE_ENV') !== 'production' &&
        nodemailer.getTestMessageUrl(info)
      ) {
        this.logger.log(
          `Ethereal Preview URL: ${nodemailer.getTestMessageUrl(info)}`,
        );
      }
      return info;
    } catch (error) {
      this.logger.error(
        `Failed to send email via SMTP to ${maskEmail(to)}`,
        error,
      );
      // Read by isDeliveryUnknown(): did the body get handed over before this failed?
      if (error && typeof error === 'object') {
        (error as { bodySent?: boolean }).bodySent = deliveryProbe.bodySent;
      }
      throw error;
    }
  }

  async sendWelcomeEmail(to: string, name: string, brand?: any) {
    let baseUrl =
      this.configService.get('FRONTEND_URL') || 'http://localhost:3000';
    if (brand?.websiteUrl) {
      baseUrl = brand.websiteUrl.replace(/\/$/, '');
    }

    const templateData = {
      name,
      loginUrl: `${baseUrl}/login`,
      brand,
    };
    const fallbackSubject = brand
      ? `Welcome to ${brand.name}`
      : 'Welcome to YBB Platform';
    const { subject, html } = await this.resolveEmailContent({
      type: 'welcome',
      fallbackTemplateName: 'welcome',
      fallbackSubject,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendPaymentSuccessEmail(
    to: string,
    paymentData: any,
    receiptBuffer?: Buffer,
  ) {
    const templateData = {
      name: paymentData.name,
      amount: paymentData.amount,
      currency: paymentData.currency || 'IDR',
      orderId: paymentData.orderId,
      date: new Date().toLocaleDateString(),
      description: paymentData.description,
      invoiceUrl: paymentData.invoiceUrl || '#',
      paymentsPageUrl:
        paymentData.paymentsPageUrl || paymentData.invoiceUrl || '#',
      submissionPageUrl: paymentData.submissionPageUrl || '',
      brand: paymentData.brand,
      program: paymentData.program,
      brandId: paymentData.brandId,
      programId: paymentData.programId,
    };

    const attachments = receiptBuffer
      ? [
          {
            filename: `receipt-${paymentData.orderId}.pdf`,
            content: receiptBuffer,
          },
        ]
      : [];

    const { subject, html } = await this.resolveEmailContent({
      type: 'payment_received',
      fallbackTemplateName: 'payment-success',
      fallbackSubject: this.subjectWithProgram(
        'Payment Confirmed',
        'Payment Confirmation',
        paymentData.program,
      ),
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html, attachments);
  }

  // "<base> - <program>", or the generic subject when the name is missing, so
  // a blank program never renders as "<base> - " or "undefined".
  private subjectWithProgram(
    base: string,
    genericSubject: string,
    program?: string | null,
  ): string {
    const name = typeof program === 'string' ? program.trim() : '';
    return name ? `${base} - ${name}` : genericSubject;
  }

  // Receipt that the application was submitted. Says nothing about review
  // outcome or timing: acceptance is announced only by application_accepted.
  async sendApplicationSubmittedEmail(
    to: string,
    data: {
      name: string;
      program?: string;
      applicationId?: string;
      submittedAt?: string;
      portalUrl: string;
      brand?: any;
    },
  ) {
    const submittedDate = data.submittedAt ? new Date(data.submittedAt) : null;
    const templateData = {
      name: data.name,
      program: data.program,
      applicationId: data.applicationId,
      submittedDateFormatted:
        submittedDate && !Number.isNaN(submittedDate.getTime())
          ? submittedDate.toLocaleDateString('en-US', {
              year: 'numeric',
              month: 'long',
              day: 'numeric',
              timeZone: 'Asia/Jakarta', // program deadlines are in WIB
            })
          : undefined,
      portalUrl: data.portalUrl,
      brand: data.brand,
    };
    const { subject, html } = await this.resolveEmailContent({
      type: 'application_submitted',
      fallbackTemplateName: 'application-submitted',
      fallbackSubject: this.subjectWithProgram(
        'Application Submitted',
        'Application Submitted',
        data.program || data.brand?.name,
      ),
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  // Sent ~3 days after payment if the application still hasn't been
  // submitted. Warm nudge, not a warning — the fee is already paid, so
  // nothing is at risk except the LoA staying blocked until they submit.
  async sendSubmissionNudgeEmail(
    to: string,
    data: {
      name: string;
      program?: string;
      applicationId?: string;
      submissionUrl: string;
      brand?: any;
    },
  ) {
    const templateData = {
      name: data.name,
      program: data.program,
      applicationId: data.applicationId,
      submissionUrl: data.submissionUrl,
      brand: data.brand,
    };
    const fallbackSubject = data.brand?.name
      ? `Finish Your Application - ${data.brand.name}`
      : 'Finish Your Application';
    const { subject, html } = await this.resolveEmailContent({
      type: 'submission_nudge',
      fallbackTemplateName: 'submission-nudge',
      fallbackSubject,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  // Lifecycle nudge to a draft that never started the registration fee.
  // Factual and transactional: no promises, no marketing. Nudge 2 is the
  // last one the system ever sends for the application.
  async sendDraftNudgeEmail(
    to: string,
    data: {
      name?: string;
      program?: string;
      nudgeNumber: number;
      submissionUrl: string;
      deadline?: string;
      brand?: any;
    },
  ) {
    const isLast = data.nudgeNumber >= 2;
    const baseSubject = isLast
      ? 'Last Reminder: Complete Your Registration'
      : 'Complete Your Registration';
    const deadline = data.deadline ? new Date(data.deadline) : null;
    const templateData = {
      // full_name is '' until onboarding; never render "Hi ,".
      name: data.name?.trim() || 'there',
      program: data.program,
      isLast,
      submissionUrl: data.submissionUrl,
      deadlineFormatted:
        deadline && !Number.isNaN(deadline.getTime())
          ? deadline.toLocaleDateString('en-US', {
              year: 'numeric',
              month: 'long',
              day: 'numeric',
              timeZone: 'Asia/Jakarta', // program deadlines are in WIB
            })
          : undefined,
      brand: data.brand,
    };
    const { subject, html } = await this.resolveEmailContent({
      type: 'draft_nudge',
      fallbackTemplateName: 'draft-nudge',
      fallbackSubject: this.subjectWithProgram(baseSubject, baseSubject, data.program),
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  // Fully Funded selection result. Factual and transactional: no fee amounts,
  // no dates promised. Not awarded is not a rejection - the applicant can still
  // join as Self-Funded - and the copy must keep saying so.
  async sendFundingResultEmail(
    to: string,
    data: {
      name?: string;
      program?: string;
      decision: 'awarded' | 'not_awarded';
      portalUrl: string;
      brand?: any;
    },
  ) {
    const templateData = {
      // full_name is '' until onboarding; never render "Hi ,".
      name: data.name?.trim() || 'there',
      program: data.program,
      isAwarded: data.decision === 'awarded',
      portalUrl: data.portalUrl,
      brand: data.brand,
    };
    const baseSubject = 'Your Fully Funded Result';
    const { subject, html } = await this.resolveEmailContent({
      type: 'funding_result',
      fallbackTemplateName: 'funding-result',
      fallbackSubject: this.subjectWithProgram(baseSubject, baseSubject, data.program),
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  // The ONLY message in the system permitted to say an application is
  // approved — every other acceptance-adjacent email (LoA-ready, reminders)
  // must stay silent on approval status so this stays the single source of
  // truth for "you got in".
  async sendApplicationAcceptedEmail(
    to: string,
    data: {
      name: string;
      program?: string;
      applicationId?: string;
      documentsUrl: string;
      brand?: any;
    },
  ) {
    const templateData = {
      name: data.name,
      program: data.program,
      applicationId: data.applicationId,
      documentsUrl: data.documentsUrl,
      brand: data.brand,
    };
    const fallbackSubject = data.brand?.name
      ? `Your Application Has Been Accepted - ${data.brand.name}`
      : 'Your Application Has Been Accepted';
    const { subject, html } = await this.resolveEmailContent({
      type: EmailTemplate.APPLICATION_ACCEPTED,
      fallbackTemplateName: 'application-accepted',
      fallbackSubject,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  // Agreement-letter (and other participant-document) review outcomes.
  // Approve carries no note; reject/request_revision always do (the API
  // enforces that), and the note is the whole reason these emails exist.
  async sendDocumentApprovedEmail(
    to: string,
    data: {
      name: string;
      program?: string;
      documentName: string;
      brand?: any;
    },
  ) {
    const templateData = {
      name: data.name,
      program: data.program,
      documentName: data.documentName,
      documentsUrl: this.resolveDocumentsUrl(data.brand),
      brand: data.brand,
    };
    const fallbackSubject = data.brand?.name
      ? `Your ${data.documentName} Has Been Approved - ${data.brand.name}`
      : `Your ${data.documentName} Has Been Approved`;
    const { subject, html } = await this.resolveEmailContent({
      type: 'document_approved',
      fallbackTemplateName: 'document-approved',
      fallbackSubject,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendDocumentRejectedEmail(
    to: string,
    data: {
      name: string;
      program?: string;
      documentName: string;
      note: string;
      brand?: any;
    },
  ) {
    const templateData = {
      name: data.name,
      program: data.program,
      documentName: data.documentName,
      note: data.note,
      documentsUrl: this.resolveDocumentsUrl(data.brand),
      brand: data.brand,
    };
    const fallbackSubject = data.brand?.name
      ? `Update on Your ${data.documentName} - ${data.brand.name}`
      : `Update on Your ${data.documentName}`;
    const { subject, html } = await this.resolveEmailContent({
      type: 'document_rejected',
      fallbackTemplateName: 'document-rejected',
      fallbackSubject,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendDocumentRevisionRequestedEmail(
    to: string,
    data: {
      name: string;
      program?: string;
      documentName: string;
      note: string;
      brand?: any;
    },
  ) {
    const templateData = {
      name: data.name,
      program: data.program,
      documentName: data.documentName,
      note: data.note,
      documentsUrl: this.resolveDocumentsUrl(data.brand),
      brand: data.brand,
    };
    const fallbackSubject = data.brand?.name
      ? `Revision Needed for Your ${data.documentName} - ${data.brand.name}`
      : `Revision Needed for Your ${data.documentName}`;
    const { subject, html } = await this.resolveEmailContent({
      type: 'document_revision_requested',
      fallbackTemplateName: 'document-revision-requested',
      fallbackSubject,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  // On-demand "send me my receipt" email — distinct from
  // sendPaymentSuccessEmail because it can be triggered by an admin long
  // after the payment happened, so it must never say "payment successful".
  async sendReceiptEmail(
    to: string,
    receiptData: any,
    receiptBuffer?: Buffer,
  ) {
    const templateData = {
      name: receiptData.name,
      amount: receiptData.amount,
      currency: receiptData.currency || 'IDR',
      orderId: receiptData.orderId,
      date: new Date().toLocaleDateString(),
      description: receiptData.description,
      invoiceUrl: receiptData.invoiceUrl || '#',
      brand: receiptData.brand,
      program: receiptData.program,
      brandId: receiptData.brandId,
      programId: receiptData.programId,
    };

    const attachments = receiptBuffer
      ? [
          {
            filename: `receipt-${receiptData.orderId}.pdf`,
            content: receiptBuffer,
          },
        ]
      : [];

    const fallbackSubject = `Your receipt for ${receiptData.description || receiptData.program || 'your payment'}`;

    const { subject, html } = await this.resolveEmailContent({
      type: 'payment_receipt',
      fallbackTemplateName: 'payment-receipt',
      fallbackSubject,
      data: templateData,
    });

    this.logger.log(
      `[sendReceiptEmail] Sending receipt email to=${maskEmail(to)} orderId=${receiptData.orderId} hasAttachment=${attachments.length > 0}`,
    );

    return this.sendRawEmail(to, subject, html, attachments);
  }

  async sendForgotPasswordEmail(
    to: string,
    name: string,
    token: string,
    brand?: any,
  ) {
    let baseUrl =
      this.configService.get('FRONTEND_URL') || 'http://localhost:3000';
    if (brand?.websiteUrl) {
      baseUrl = brand.websiteUrl.replace(/\/$/, '');
    }

    const normalizedBaseUrl = /^https?:\/\//i.test(baseUrl)
      ? baseUrl
      : `https://${baseUrl}`;
    const resetUrl = `${normalizedBaseUrl.replace(/\/$/, '')}/auth/reset-password?token=${encodeURIComponent(token)}`;

    const templateData = {
      name,
      resetUrl,
      brand,
    };

    const fallbackSubject = brand
      ? `Reset Your Password - ${brand.name}`
      : 'Reset Your Password';
    const { subject, html } = await this.resolveEmailContent({
      type: 'password_reset',
      fallbackTemplateName: 'forgot-password',
      fallbackSubject,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  /**
   * Admin dashboard set-password link (new admin invite, or "Send password link" on an
   * existing one). The base URL is the dashboard's, not the participant brand's, so it
   * comes from ADMIN_DASHBOARD_URL (already enumerated in the compose file).
   */
  async sendAdminPasswordLinkEmail(
    to: string,
    data: {
      name: string;
      token: string;
      kind: 'invite' | 'reset';
      roleName?: string;
      expiresInHours?: number;
      selfRequested?: boolean;
      brand?: unknown;
    },
  ) {
    const baseUrl = (
      this.configService.get<string>('ADMIN_DASHBOARD_URL') || 'http://localhost:3001'
    ).replace(/\/$/, '');
    const isInvite = data.kind === 'invite';
    // Events from an API build that predates these fields were all 72h links.
    const expiresInHours = data.expiresInHours ?? 72;
    const html = await this.compileTemplate('admin-password-link', {
      name: data.name,
      roleName: data.roleName,
      isInvite,
      selfRequested: !isInvite && data.selfRequested === true,
      expiresInHours,
      singleHour: expiresInHours === 1,
      setPasswordUrl: `${baseUrl}/set-password?token=${encodeURIComponent(data.token)}`,
      brand: data.brand,
    });
    const subject = isInvite
      ? 'You now have access to the YBB admin dashboard'
      : data.selfRequested
        ? 'Reset your YBB admin dashboard password'
        : 'Set a new password for the YBB admin dashboard';
    return this.sendRawEmail(to, subject, html);
  }

  async sendVerificationEmail(
    to: string,
    name: string,
    token: string,
    brand?: any,
  ) {
    this.logger.log(
      `[sendVerificationEmail] Preparing verification email for ${maskEmail(to)} (name: ${name})`,
    );
    // Determine base URL: modify logic to prioritize brand.websiteUrl
    let baseUrl =
      this.configService.get('FRONTEND_URL') || 'http://localhost:3000';

    if (brand?.websiteUrl) {
      // Remove trailing slash if present
      baseUrl = brand.websiteUrl.replace(/\/$/, '');
    }

    this.logger.log(
      `[sendVerificationEmail] Using base URL for link: ${baseUrl}`,
    );

    const normalizedBaseUrl = /^https?:\/\//i.test(baseUrl)
      ? baseUrl
      : `https://${baseUrl}`;
    const verificationUrl = `${normalizedBaseUrl.replace(/\/$/, '')}/auth/verify-email?token=${encodeURIComponent(token)}`;

    const templateData = {
      name,
      verificationUrl,
      brand,
    };
    const fallbackSubject = brand
      ? `Verify Your Email for ${brand.name}`
      : 'Verify Your Email Address';
    const { subject, html } = await this.resolveEmailContent({
      type: 'email_verification',
      fallbackTemplateName: 'verify-email',
      fallbackSubject,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  // cancelUrl arrives pre-built (the API resolves brand.websiteUrl vs.
  // FRONTEND_URL itself, same as it does for every other token link), so
  // this just forwards it - no baseUrl logic duplicated here.
  async sendAccountDeletionRequestedEmail(
    to: string,
    name: string,
    cancelUrl: string,
    scheduledDeletionDate: string,
    brand?: any,
  ) {
    const templateData = {
      name,
      cancelUrl,
      scheduledDeletionDate: formatDate(scheduledDeletionDate),
      brand,
    };
    const fallbackSubject = brand
      ? `Your ${brand.name} account is scheduled for deletion`
      : 'Your account is scheduled for deletion';
    const { subject, html } = await this.resolveEmailContent({
      type: 'account_deletion_requested',
      fallbackTemplateName: 'account-deletion-requested',
      fallbackSubject,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendAccountDeletionReminderEmail(
    to: string,
    name: string,
    cancelUrl: string,
    scheduledDeletionDate: string,
    brand?: any,
  ) {
    const templateData = {
      name,
      cancelUrl,
      scheduledDeletionDate: formatDate(scheduledDeletionDate),
      brand,
    };
    const fallbackSubject = brand
      ? `Reminder: your ${brand.name} account will be deleted soon`
      : 'Reminder: your account will be deleted soon';
    const { subject, html } = await this.resolveEmailContent({
      type: 'account_deletion_reminder',
      fallbackTemplateName: 'account-deletion-reminder',
      fallbackSubject,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendAccountDeletionCancelledEmail(to: string, name: string, brand?: any) {
    let baseUrl =
      this.configService.get('FRONTEND_URL') || 'http://localhost:3000';
    if (brand?.websiteUrl) {
      baseUrl = brand.websiteUrl.replace(/\/$/, '');
    }

    const templateData = {
      name,
      loginUrl: `${baseUrl}/login`,
      brand,
    };
    const fallbackSubject = brand
      ? `Your ${brand.name} account deletion was cancelled`
      : 'Your account deletion was cancelled';
    const { subject, html } = await this.resolveEmailContent({
      type: 'account_deletion_cancelled',
      fallbackTemplateName: 'account-deletion-cancelled',
      fallbackSubject,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  // Sent by the purge job BEFORE it anonymises the account - by the time
  // this arrives the recipient's own record no longer resembles this email,
  // which is expected: this is the last message that could ever reach them.
  async sendAccountDeletionCompletedEmail(to: string, name: string, brand?: any) {
    const templateData = { name, brand };
    const fallbackSubject = brand
      ? `Your ${brand.name} account has been deleted`
      : 'Your account has been deleted';
    const { subject, html } = await this.resolveEmailContent({
      type: 'account_deletion_completed',
      fallbackTemplateName: 'account-deletion-completed',
      fallbackSubject,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendManualPaymentReceivedEmail(to: string, paymentData: any) {
    const templateData = {
      name: paymentData.name,
      amount: paymentData.amount,
      currency: paymentData.currency || 'IDR',
      orderId: paymentData.orderId,
      date: new Date().toLocaleDateString(),
      brand: paymentData.brand,
      program: paymentData.program,
      brandId: paymentData.brandId,
      programId: paymentData.programId,
    };
    const { subject, html } = await this.resolveEmailContent({
      type: 'manual_payment_received',
      fallbackTemplateName: 'manual-payment-received',
      fallbackSubject: this.subjectWithProgram(
        'Payment Proof Received',
        'Payment Proof Received',
        paymentData.program,
      ),
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendPaymentFailedEmail(to: string, paymentData: any) {
    const retryUrl = this.configService.get('FRONTEND_URL')
      ? `${this.configService.get('FRONTEND_URL')}/dashboard/payments`
      : '#';

    const templateData = {
      name: paymentData.name,
      amount: paymentData.amount,
      currency: paymentData.currency || 'IDR',
      orderId: paymentData.orderId,
      date: new Date().toLocaleDateString(),
      reason: paymentData.reason,
      retryUrl: paymentData.retryUrl || retryUrl,
      brand: paymentData.brand,
      program: paymentData.program,
      brandId: paymentData.brandId,
      programId: paymentData.programId,
    };
    const { subject, html } = await this.resolveEmailContent({
      type: 'payment_failed',
      fallbackTemplateName: 'payment-failed',
      fallbackSubject: 'Payment Failed',
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendPaymentIssueAlternativeEmail(to: string, paymentData: any) {
    const firstName =
      typeof paymentData.name === 'string'
        ? paymentData.name.trim().split(/\s+/)[0] || 'there'
        : 'there';

    const templateData = {
      firstName,
      programName: paymentData.programName,
      paymentUrl: paymentData.paymentUrl,
      brand: paymentData.brand,
      program: paymentData.programName,
      brandId: paymentData.brandId,
      programId: paymentData.programId,
      orderId: paymentData.orderId,
      amount: paymentData.amount,
      currency: paymentData.currency,
    };
    const { subject, html } = await this.resolveEmailContent({
      type: 'payment_issue_alternative',
      fallbackTemplateName: 'payment-issue-alternative',
      fallbackSubject: this.subjectWithProgram(
        'Alternative Payment Options',
        'Alternative Payment Options for Your YBB Program',
        paymentData.programName,
      ),
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendPaymentRejectedEmail(to: string, paymentData: any) {
    const fallbackPaymentsUrl = this.configService.get('FRONTEND_URL')
      ? `${this.configService.get('FRONTEND_URL')}/dashboard/payments`
      : '#';

    const templateData = {
      name: paymentData.name,
      amount: paymentData.amount,
      currency: paymentData.currency || 'IDR',
      orderId: paymentData.orderId,
      date: new Date().toLocaleDateString(),
      reason: paymentData.reason || 'No reason provided',
      paymentsPageUrl: paymentData.paymentsPageUrl || fallbackPaymentsUrl,
      brand: paymentData.brand,
      program: paymentData.program,
      brandId: paymentData.brandId,
      programId: paymentData.programId,
    };
    const { subject, html } = await this.resolveEmailContent({
      type: 'payment_rejected',
      fallbackTemplateName: 'payment-rejected',
      fallbackSubject: this.subjectWithProgram(
        'Payment Not Verified',
        'Payment Not Verified',
        paymentData.program,
      ),
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendPaymentReminderEmail(to: string, paymentData: any) {
    const fallbackPaymentsUrl = this.configService.get('FRONTEND_URL')
      ? `${this.configService.get('FRONTEND_URL')}/dashboard/payments`
      : '#';

    const templateData = {
      name: paymentData.name,
      amount: paymentData.amount,
      currency: paymentData.currency || 'IDR',
      orderId: paymentData.orderId,
      date: new Date().toLocaleDateString(),
      paymentsPageUrl: paymentData.paymentsPageUrl || fallbackPaymentsUrl,
      brand: paymentData.brand,
      program: paymentData.program,
      brandId: paymentData.brandId,
      programId: paymentData.programId,
    };
    const { subject, html } = await this.resolveEmailContent({
      type: 'payment_reminder',
      fallbackTemplateName: 'payment-reminder',
      fallbackSubject: 'Continue Your Payment',
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendSubmissionReminderEmail(to: string, reminderData: any) {
    const fallbackSubmissionUrl = this.configService.get('FRONTEND_URL')
      ? `${this.configService.get('FRONTEND_URL')}/dashboard/submission`
      : '#';

    const daysRemaining = Number(reminderData.daysRemaining) || 0;
    const deadline = reminderData.deadline ? new Date(reminderData.deadline) : null;
    const isLastDay = daysRemaining === 1;

    const templateData = {
      name: reminderData.name,
      daysRemaining,
      isLastDay,
      daysRemainingLabel: isLastDay ? '1 day' : `${daysRemaining} days`,
      deadlineFormatted: deadline ? deadline.toLocaleDateString() : undefined,
      submissionPageUrl: reminderData.submissionPageUrl || fallbackSubmissionUrl,
      brand: reminderData.brand,
      program: reminderData.program,
      brandId: reminderData.brandId,
      programId: reminderData.programId,
    };
    const { subject, html } = await this.resolveEmailContent({
      type: 'submission_deadline_reminder',
      fallbackTemplateName: 'submission-deadline-reminder',
      fallbackSubject: daysRemaining === 1
        ? 'Last Day to Submit Your Application'
        : `${daysRemaining} Days Left to Submit Your Application`,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  /**
   * Internal ops digest for detectPricingTierAlerts() (see
   * pricing-tier-alerts.util.ts in the API service) - NOT a brand-templated
   * participant email, so it deliberately skips resolveEmailContent()/the
   * shared layout.hbs: that footer's copy ("you registered for {{brand.name}}")
   * would be actively wrong for an internal recipient, and there is no brand
   * to key a managed-template override on. Built as a plain self-contained
   * table instead.
   */
  async sendPricingTierCoverageAlertEmail(
    to: string,
    data: { programs: Array<{ programId: string; programName: string; brandName: string; tiers: Array<{ tierId: string; tierName: string; state: 'lapsed' | 'expiring'; sinceDate?: string; daysDark?: number; coverageEndDate?: string }>; uncoveredCategories?: string[] }> },
  ) {
    const lapsedRows: string[] = [];
    const expiringRows: string[] = [];
    const uncoveredRows: string[] = [];

    for (const program of data.programs) {
      for (const tier of program.tiers) {
        const row = `
          <tr>
            <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtml(program.brandName)} / ${escapeHtml(program.programName)}</td>
            <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtml(tier.tierName)}</td>
            <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${
              tier.state === 'lapsed'
                ? `Dark since ${formatDate(tier.sinceDate)} (${tier.daysDark ?? 0} day${tier.daysDark === 1 ? '' : 's'})`
                : `Coverage ends ${formatDate(tier.coverageEndDate)}`
            }</td>
          </tr>`;
        if (tier.state === 'lapsed') lapsedRows.push(row);
        else expiringRows.push(row);
      }

      // An uncovered category means participants in it cannot pay the
      // mandatory registration fee, so they cannot submit at all. This is
      // listed FIRST in the email because it is the most severe of the three
      // and, unlike a lapsed tier, it can be caused by a deactivation that
      // leaves no tier row to report.
      for (const category of program.uncoveredCategories ?? []) {
        uncoveredRows.push(`
          <tr>
            <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtml(program.brandName)} / ${escapeHtml(program.programName)}</td>
            <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtml(category)}</td>
            <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">No purchasable registration tier - participants in this category cannot pay or submit</td>
          </tr>`);
      }
    }

    const lapsedCount = lapsedRows.length;
    const expiringCount = expiringRows.length;
    const uncoveredCount = uncoveredRows.length;
    const subject =
      uncoveredCount > 0
        ? `[Action Required] ${uncoveredCount} participation categor(y/ies) cannot be paid for`
        : lapsedCount > 0
          ? `[Action Required] ${lapsedCount} pricing tier(s) unpurchasable right now`
          : `[Heads Up] ${expiringCount} pricing tier(s) losing coverage soon`;

    const table = (title: string, rows: string[]) =>
      rows.length === 0
        ? ''
        : `
        <h3 style="margin:24px 0 8px;font-size:16px;color:#111827;">${title}</h3>
        <table style="width:100%;border-collapse:collapse;font-size:14px;color:#374151;">
          <thead>
            <tr style="text-align:left;">
              <th style="padding:8px 12px;border-bottom:2px solid #e5e7eb;">Program</th>
              <th style="padding:8px 12px;border-bottom:2px solid #e5e7eb;">Tier</th>
              <th style="padding:8px 12px;border-bottom:2px solid #e5e7eb;">Detail</th>
            </tr>
          </thead>
          <tbody>${rows.join('')}</tbody>
        </table>`;

    const html = `
      <div style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;max-width:640px;margin:0 auto;padding:24px;color:#111827;">
        <h2 style="margin:0 0 8px;font-size:20px;">Pricing tier coverage alert</h2>
        <p style="margin:0 0 16px;color:#4b5563;">
          Daily scan found ${uncoveredCount} uncovered categor(y/ies), ${lapsedCount} lapsed and ${expiringCount} expiring pricing tier(s)
          across published programs. An uncovered category blocks registration entirely; lapsed tiers are currently unpurchasable.
        </p>
        ${table('Uncovered categories (registration blocked)', uncoveredRows)}
        ${table('Lapsed (active outage)', lapsedRows)}
        ${table('Expiring soon', expiringRows)}
      </div>`;

    return this.sendRawEmail(to, subject, html);
  }

  /**
   * Nightly regression digest for ReadinessSnapshotService (API). Same
   * reasoning as sendPricingTierCoverageAlertEmail above: an internal ops
   * alert, not a brand-templated participant email, so it skips
   * resolveEmailContent()/layout.hbs and builds a plain self-contained
   * table. Reports change (new blockers only), not full state — the caller
   * already filtered out blockers that existed in the previous snapshot.
   */
  async sendReadinessRegressionDigest(data: {
    subjectType: string;
    subjectId: string;
    programName: string;
    brandId: string;
    brandName: string;
    newBlockers: Array<{ ruleId: string; title: string; symptom: string }>;
  }) {
    const recipients = this.resolveOpsAlertRecipients();
    if (recipients.length === 0) {
      this.logger.error(
        `[readiness-regression] program=${data.subjectId} has ${data.newBlockers.length} new blocker(s) ` +
          `but OPS_ALERT_EMAILS is missing or empty - no email can be delivered. Set OPS_ALERT_EMAILS to a ` +
          `comma-separated recipient list.`,
      );
      return;
    }

    const adminBaseUrl = (
      this.configService.get<string>('ADMIN_DASHBOARD_URL') || 'http://localhost:3001'
    ).replace(/\/$/, '');
    const readinessUrl = `${adminBaseUrl}/platform/readiness`;

    const rows = data.newBlockers
      .map(
        (blocker) => `
          <tr>
            <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtml(blocker.title)}</td>
            <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtml(blocker.symptom)}</td>
          </tr>`,
      )
      .join('');

    const subject = `[Action Required] ${data.newBlockers.length} new readiness blocker(s) - ${data.programName}`;

    const html = `
      <div style="font-family:'Segoe UI',Helvetica,Arial,sans-serif;max-width:640px;margin:0 auto;padding:24px;color:#111827;">
        <h2 style="margin:0 0 8px;font-size:20px;">Readiness regression detected</h2>
        <p style="margin:0 0 16px;color:#4b5563;">
          ${escapeHtml(data.programName)} (${escapeHtml(data.brandName)}) is published and now has
          ${data.newBlockers.length} new blocker(s) it did not have at the last check.
        </p>
        <table style="width:100%;border-collapse:collapse;font-size:14px;color:#374151;">
          <thead>
            <tr style="text-align:left;">
              <th style="padding:8px 12px;border-bottom:2px solid #e5e7eb;">Blocker</th>
              <th style="padding:8px 12px;border-bottom:2px solid #e5e7eb;">Symptom</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
        <p style="margin:24px 0 0;">
          <a href="${escapeHtml(readinessUrl)}" style="color:#1D4ED8;">View readiness details</a>
        </p>
      </div>`;

    for (const recipient of recipients) {
      await this.sendRawEmail(recipient, subject, html);
    }
  }

  private resolveOpsAlertRecipients(): string[] {
    const raw = this.configService.get<string>('OPS_ALERT_EMAILS') ?? '';
    return raw
      .split(',')
      .map((email) => email.trim())
      .filter((email) => email.length > 0);
  }

  async sendPaymentRefundedEmail(to: string, paymentData: any) {
    const templateData = {
      name: paymentData.name,
      amount: paymentData.amount,
      currency: paymentData.currency || 'IDR',
      orderId: paymentData.orderId,
      date: new Date().toLocaleDateString(),
      description: paymentData.description,
      brand: paymentData.brand,
      program: paymentData.program,
      brandId: paymentData.brandId,
      programId: paymentData.programId,
    };
    const { subject, html } = await this.resolveEmailContent({
      type: 'payment_refunded',
      fallbackTemplateName: 'payment-refunded',
      fallbackSubject: 'Payment Refunded',
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendSupportTicketCreatedEmail(to: string, payload: any) {
    const templateData = {
      name: payload.name || 'Participant',
      ticketNumber: payload.ticketNumber,
      subject: payload.subject,
      category: payload.category,
      subCategory: payload.subCategory,
      priority: payload.priority,
      status: payload.status || 'open',
      supportUrl: this.resolveSupportUrl(payload.brand),
      brand: payload.brand,
      program: payload.program,
      brandId: payload.brandId ?? payload.brand?.id,
      programId: payload.programId ?? payload.program?.id,
    };
    const { subject, html } = await this.resolveEmailContent({
      type: 'support_ticket_created',
      fallbackTemplateName: 'support-ticket-created',
      fallbackSubject: `Support Ticket Received (${payload.ticketNumber})`,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendSupportTicketReplyEmail(to: string, payload: any) {
    const templateData = {
      name: payload.name || 'Participant',
      ticketNumber: payload.ticketNumber,
      subject: payload.subject,
      status: payload.status,
      responderName: payload.responderName || 'Support Team',
      messagePreview:
        payload.messagePreview || 'You have a new update from support.',
      supportUrl: this.resolveSupportUrl(payload.brand),
      brand: payload.brand,
      program: payload.program,
      brandId: payload.brandId ?? payload.brand?.id,
      programId: payload.programId ?? payload.program?.id,
    };
    const { subject, html } = await this.resolveEmailContent({
      type: 'support_ticket_replied',
      fallbackTemplateName: 'support-ticket-replied',
      fallbackSubject: `New Support Reply (${payload.ticketNumber})`,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendSupportTicketStatusUpdatedEmail(to: string, payload: any) {
    const templateData = {
      name: payload.name || 'Participant',
      ticketNumber: payload.ticketNumber,
      subject: payload.subject,
      previousStatus: payload.previousStatus,
      status: payload.status,
      supportUrl: this.resolveSupportUrl(payload.brand),
      brand: payload.brand,
      program: payload.program,
      brandId: payload.brandId ?? payload.brand?.id,
      programId: payload.programId ?? payload.program?.id,
    };
    const { subject, html } = await this.resolveEmailContent({
      type: 'support_ticket_status_updated',
      fallbackTemplateName: 'support-ticket-status-updated',
      fallbackSubject: `Support Ticket Status Updated (${payload.ticketNumber})`,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  async sendLoaReadyEmail(
    to: string,
    data: {
      name: string;
      program?: string;
      brand?: any;
      brandId?: string;
      programId?: string;
    },
  ) {
    const templateData = {
      name: data.name,
      program: data.program,
      documentsUrl: this.resolveDocumentsUrl(data.brand, data.programId),
      brand: data.brand,
      brandId: data.brandId,
      programId: data.programId,
    };
    // Programme first: a participant registered in two editions of one brand
    // otherwise gets a subject that does not say which letter is ready.
    const subjectSuffix = data.program || data.brand?.name;
    const fallbackSubject = subjectSuffix
      ? `Your Invitation Letter Is Ready - ${subjectSuffix}`
      : 'Your Invitation Letter Is Ready';
    const { subject, html } = await this.resolveEmailContent({
      type: 'loa_ready',
      fallbackTemplateName: 'loa-ready',
      fallbackSubject,
      data: templateData,
    });
    return this.sendRawEmail(to, subject, html);
  }

  // Some brands.website_url values in prod have no scheme at all (bare
  // domains like "youthacademicforum.com"), because the column has never
  // been validated/normalized on write. Used raw in an <a href>, a bare
  // domain renders as a broken relative link instead of navigating off-site.
  // This forces every resolved base URL to be an absolute https:// origin
  // with no trailing slash. Returns undefined for empty/missing input so
  // callers can chain a `??` fallback.
  private toAbsoluteHttpsUrl(url?: string | null): string | undefined {
    if (!url) return undefined;
    const trimmed = url.trim().replace(/\/+$/, '');
    if (!trimmed) return undefined;
    return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  }

  // Shared by resolveDocumentsUrl/resolveSupportUrl: brand.websiteUrl wins,
  // then FRONTEND_URL, then a dev-only localhost fallback. In production,
  // hitting the fallback means neither source was configured — that's a
  // config bug, not a normal path, so it's logged loudly instead of
  // silently shipping a broken link to a real inbox.
  private resolvePortalBaseUrl(brand: any, callerLabel: string): string {
    const brandUrl = this.toAbsoluteHttpsUrl(brand?.websiteUrl);
    if (brandUrl) return brandUrl;

    // Participants only have accounts on their brand's portal, so a
    // FRONTEND_URL link is a best-effort guess; the publisher should have
    // sent the brand. Logged so the gap is findable.
    const fallbackUrl = this.toAbsoluteHttpsUrl(this.configService.get('FRONTEND_URL'));
    if (fallbackUrl) {
      this.logger.warn(
        `[${callerLabel}] event carried no brand.websiteUrl; linking to FRONTEND_URL fallback ${fallbackUrl}`,
      );
      return fallbackUrl;
    }

    if (this.configService.get('NODE_ENV') === 'production') {
      this.logger.error(
        `[${callerLabel}] could not resolve a portal base URL — brand.websiteUrl and FRONTEND_URL are both unset. Falling back to localhost; this link will be broken for the recipient.`,
      );
    }
    return 'http://localhost:3001';
  }

  // programId pins the edition the link is about: the portal otherwise opens
  // the participant's most-engaged edition, which may be a sibling edition.
  private resolveDocumentsUrl(brand?: any, programId?: string): string {
    const url = `${this.resolvePortalBaseUrl(brand, 'resolveDocumentsUrl')}/dashboard/documents`;
    return programId ? `${url}?programId=${encodeURIComponent(programId)}` : url;
  }

  async sendAmbassadorWelcomeEmail(
    to: string,
    data: { name: string; referralCode: string; loginUrl: string; brand?: any },
  ) {
    const fallbackSubject = data.brand?.name
      ? `You're now a ${data.brand.name} Ambassador`
      : 'Welcome to the Ambassador Program';
    const { subject, html } = await this.resolveEmailContent({
      type: 'ambassador_welcome',
      fallbackTemplateName: 'ambassador-welcome',
      fallbackSubject,
      data,
    });
    return this.sendRawEmail(to, subject, html);
  }

  /**
   * Admin-drafted participant reminder.
   *
   * Unlike every other sender here there is NO managed-template lookup and no
   * .hbs file: the admin's subject and body ARE the template, with
   * {{participant_name}} / {{program_name}} / {{payments_url}} tokens
   * substituted literally (never through Handlebars — see
   * reminder-message-tokens.ts), then wrapped in the shared brand layout.
   *
   * `bodyFormat: 'html'` (new API): body is allowlist-sanitised markup, tokens
   * are substituted escaped, no payments button (the author places a link).
   * Anything else is the legacy plain-text path, kept until the API deploys.
   */
  async sendParticipantReminderEmail(
    to: string,
    data: {
      subject: string;
      body: string;
      bodyFormat?: 'html' | 'text';
      participantName: string;
      programName: string;
      paymentsUrl?: string;
      replyTo?: string;
      allowFallback?: boolean;
      footerReason?: string;
      // `unknown` rather than the `any` the older senders use: this method is
      // new, and the brand blob is only ever forwarded, never read here.
      brand?: unknown;
      brandId?: string;
      programId?: string;
    },
  ) {
    const participantName = data.participantName || 'Participant';
    const programName = data.programName || '';
    const paymentsUrl =
      data.paymentsUrl?.trim() || this.resolvePaymentsUrl(data.brand);
    const values = { participantName, programName, paymentsUrl };

    const subject = renderReminderSubjectTokens(data.subject, values);

    const templateData = this.enrichTemplateData({
      name: participantName,
      program: programName,
      paymentsUrl,
      brand: data.brand,
      brandId: data.brandId,
      programId: data.programId,
      footerReason: data.footerReason,
    }) as Record<string, unknown>;

    let body: string;
    if (data.bodyFormat === 'html') {
      const accent =
        this.normalizeHexColor((data.brand as any)?.primaryColor) ?? '#1C57B3';
      body = renderReminderTokens(
        sanitizeAndStyleEmailHtml(data.body, accent),
        values,
      );
    } else {
      // Escape first, substitute second: the token values are escaped by
      // renderReminderTokens, so substituting before escaping would double-escape.
      body =
        renderReminderTokens(this.renderPlainTextAsHtml(data.body), values) +
        `<div style="text-align: center;"><a href="${escapeHtml(paymentsUrl)}" class="cta-button">Go to Payments</a></div>`;
    }

    const html = this.renderBodyWithLayout(body, templateData);
    try {
      return (await this.sendRawEmail(to, subject, html, undefined, {
        replyTo: data.replyTo,
        allowFallback: data.allowFallback,
      })) as unknown;
    } catch (error) {
      throw isDeliveryUnknown(error) ? new DeliveryUnknownError() : error;
    }
  }

  /**
   * Plain text to email-safe HTML: escape everything, blank lines become
   * paragraphs, single newlines become line breaks. Nothing an admin types can
   * introduce markup.
   */
  private renderPlainTextAsHtml(text: string): string {
    return text
      .replace(/\r\n/g, '\n')
      .split(/\n{2,}/)
      .map((paragraph) => paragraph.trim())
      .filter((paragraph) => paragraph.length > 0)
      .map(
        (paragraph) =>
          `<p style="font-size: 15px; color: #4b5563; line-height: 1.6; text-align: left; margin: 0 0 16px;">${escapeHtml(
            paragraph,
          ).replace(/\n/g, '<br>')}</p>`,
      )
      .join('');
  }

  private resolvePaymentsUrl(brand?: any): string {
    return `${this.resolvePortalBaseUrl(brand, 'resolvePaymentsUrl')}/dashboard/payments`;
  }

  private resolveSupportUrl(brand?: any): string {
    return `${this.resolvePortalBaseUrl(brand, 'resolveSupportUrl')}/dashboard/support-tickets`;
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDate(iso: string | undefined): string {
  if (!iso) return 'unknown date';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? 'unknown date' : date.toLocaleDateString();
}
