import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import {
  EMAIL_SEND_CONCURRENCY,
  EmailService,
  SMTP_MAX_MESSAGES_PER_SECOND,
} from './email.service';
import { DeliveryUnknownError, trackBodyHandoff } from './delivery-unknown';
import * as net from 'net';

// Real nodemailer, wrapped so the transport options can be asserted.
jest.mock('nodemailer', () => {
  const actual = jest.requireActual<typeof import('nodemailer')>('nodemailer');
  return { ...actual, createTransport: jest.fn(actual.createTransport) };
});

// Real templates, stubbed transport + managed-template lookup: asserts the
// fallback subjects and that the new submitted template renders.
describe('EmailService fallback subjects', () => {
  let service: EmailService;
  let sendRawEmail: jest.SpyInstance;

  beforeEach(() => {
    const config = {
      get: (key: string) => (key === 'SMTP_HOST' ? 'localhost' : undefined),
    } as unknown as ConfigService;
    service = new EmailService(config);
    jest
      .spyOn(service as any, 'fetchManagedTemplate')
      .mockResolvedValue(null);
    sendRawEmail = jest
      .spyOn(service, 'sendRawEmail')
      .mockResolvedValue(undefined as never);
  });

  describe('sendAdminPasswordLinkEmail', () => {
    const withAdminUrl = (url?: string) => {
      const config = {
        get: (key: string) => (key === 'ADMIN_DASHBOARD_URL' ? url : undefined),
      } as unknown as ConfigService;
      const svc = new EmailService(config);
      jest.spyOn(svc as any, 'fetchManagedTemplate').mockResolvedValue(null);
      const send = jest.spyOn(svc, 'sendRawEmail').mockResolvedValue(undefined as never);
      return { svc, send };
    };

    it('invite: names the role, links to the dashboard /set-password with the encoded token, says 72 hours', async () => {
      const { svc, send } = withAdminUrl('https://admin.example.com/');
      await svc.sendAdminPasswordLinkEmail('new@ybb.org', {
        name: 'Rani', token: 'abc+/=', kind: 'invite', roleName: 'Reviewer', brand: { name: 'YBB Platform' },
      });

      const [to, subject, html] = send.mock.calls[0] as [string, string, string];
      expect(to).toBe('new@ybb.org');
      expect(subject).toBe('You now have access to the YBB admin dashboard');
      expect(html).toContain("You've been given access to the YBB admin dashboard");
      expect(html).toContain('<strong>Reviewer</strong>');
      expect(html).toContain('href="https://admin.example.com/set-password?token&#x3D;abc%2B%2F%3D"');
      expect(html).toContain('Set your password');
      expect(html).toContain('expires in 72 hours');
      expect(html).toContain("If you didn't request this");
      expect(html).not.toContain('linear-gradient(135');
    });

    it('reset: says a new password is required and does not name a role', async () => {
      const { svc, send } = withAdminUrl('https://admin.example.com');
      await svc.sendAdminPasswordLinkEmail('a@ybb.org', { name: 'A', token: 't', kind: 'reset', roleName: 'Reviewer' });

      const [, subject, html] = send.mock.calls[0] as [string, string, string];
      expect(subject).toBe('Set a new password for the YBB admin dashboard');
      expect(html).toContain('A new password is required for your YBB admin dashboard account');
      expect(html).not.toContain("You've been given access");
    });

    it('self-requested reset: says you asked for it, expires in 1 hour, and the current password still works', async () => {
      const { svc, send } = withAdminUrl('https://admin.example.com');
      await svc.sendAdminPasswordLinkEmail('a@ybb.org', {
        name: 'A', token: 't', kind: 'reset', roleName: 'Reviewer', expiresInHours: 1, selfRequested: true,
      });

      const [, subject, html] = send.mock.calls[0] as [string, string, string];
      expect(subject).toBe('Reset your YBB admin dashboard password');
      expect(html).toContain('You asked to reset the password for your YBB admin dashboard account');
      expect(html).toContain('expires in 1 hour and can be used once');
      expect(html).toContain('Your current password still works');
      expect(html).not.toContain('A new password is required');
    });

    it('falls back to localhost only when ADMIN_DASHBOARD_URL is unset', async () => {
      const { svc, send } = withAdminUrl(undefined);
      await svc.sendAdminPasswordLinkEmail('a@ybb.org', { name: 'A', token: 't', kind: 'invite' });
      expect((send.mock.calls[0] as string[])[2]).toContain('http://localhost:3001/set-password');
    });
  });

  describe('sendLoaReadyEmail', () => {
    it('names the program in the subject, falling back to brand, then bare', async () => {
      await service.sendLoaReadyEmail('j@example.com', {
        name: 'Jane',
        program: 'Middle East Youth Summit 6th',
        brand: { name: 'YBB' },
      });
      await service.sendLoaReadyEmail('j@example.com', { name: 'Jane', brand: { name: 'YBB' } });
      await service.sendLoaReadyEmail('j@example.com', { name: 'Jane' });

      expect(sendRawEmail.mock.calls[0][1]).toBe(
        'Your Invitation Letter Is Ready - Middle East Youth Summit 6th',
      );
      expect(sendRawEmail.mock.calls[1][1]).toBe('Your Invitation Letter Is Ready - YBB');
      expect(sendRawEmail.mock.calls[2][1]).toBe('Your Invitation Letter Is Ready');
    });

    it('links the CTA to the documents page of the program the letter is for', async () => {
      const brand = { name: 'YBB', websiteUrl: 'https://portal.example.com' };
      await service.sendLoaReadyEmail('j@example.com', { name: 'Jane', brand, programId: 'prog 7' });
      await service.sendLoaReadyEmail('j@example.com', { name: 'Jane', brand });

      // Handlebars HTML-escapes "=" as &#x3D;; mail clients decode it back.
      expect(sendRawEmail.mock.calls[0][2]).toContain(
        'href="https://portal.example.com/dashboard/documents?programId&#x3D;prog%207"',
      );
      expect(sendRawEmail.mock.calls[1][2]).toContain(
        'href="https://portal.example.com/dashboard/documents"',
      );
    });
  });

  describe('sendApplicationSubmittedEmail', () => {
    const base = {
      name: 'Jane',
      applicationId: 'app-1',
      submittedAt: '2026-11-12T23:30:00.000Z',
      portalUrl: 'https://www.example.com/dashboard/submission',
    };

    it('puts the program name in the subject', async () => {
      await service.sendApplicationSubmittedEmail('j@example.com', {
        ...base,
        program: 'Korea Youth Summit',
        brand: { name: 'YBB' },
      });

      expect(sendRawEmail.mock.calls[0][1]).toBe(
        'Application Submitted - Korea Youth Summit',
      );
    });

    it('falls back to the brand name, then the bare subject', async () => {
      await service.sendApplicationSubmittedEmail('j@example.com', {
        ...base,
        program: '',
        brand: { name: 'YBB' },
      });
      await service.sendApplicationSubmittedEmail('j@example.com', {
        ...base,
        program: undefined,
      });

      expect(sendRawEmail.mock.calls[0][1]).toBe('Application Submitted - YBB');
      expect(sendRawEmail.mock.calls[1][1]).toBe('Application Submitted');
    });

    it('renders program, date, portal link and no acceptance promise', async () => {
      await service.sendApplicationSubmittedEmail('j@example.com', {
        ...base,
        program: 'Korea Youth Summit',
      });

      const html = sendRawEmail.mock.calls[0][2] as string;
      expect(html).toContain('Korea Youth Summit');
      expect(html).toContain('November 13, 2026');
      expect(html).toContain('https://www.example.com/dashboard/submission');
      expect(html).not.toMatch(/undefined/);
      expect(html).not.toMatch(/accepted|congratulations/i);
    });

    it('omits the date line when submittedAt is missing or invalid', async () => {
      await service.sendApplicationSubmittedEmail('j@example.com', {
        ...base,
        submittedAt: 'not-a-date',
      });

      expect(sendRawEmail.mock.calls[0][2]).not.toContain('Submitted on');
    });
  });

  describe('payment subjects', () => {
    it.each([
      [
        'sendPaymentSuccessEmail',
        { program: 'KYS' },
        'Payment Confirmed - KYS',
        'Payment Confirmation',
      ],
      [
        'sendPaymentRejectedEmail',
        { program: 'KYS' },
        'Payment Not Verified - KYS',
        'Payment Not Verified',
      ],
      [
        'sendPaymentIssueAlternativeEmail',
        { programName: 'KYS' },
        'Alternative Payment Options - KYS',
        'Alternative Payment Options for Your YBB Program',
      ],
      [
        'sendManualPaymentReceivedEmail',
        { program: 'KYS' },
        'Payment Proof Received - KYS',
        'Payment Proof Received',
      ],
    ])(
      '%s: names the program, falls back to the generic subject',
      async (method, withProgram, named, generic) => {
        const send = (service as any)[method].bind(service);
        const common = {
          name: 'Jane',
          amount: 1,
          currency: 'IDR',
          orderId: 'o-1',
        };

        await send('j@example.com', { ...common, ...withProgram });
        await send('j@example.com', {
          ...common,
          program: '   ',
          programName: null,
        });
        await send('j@example.com', common);

        expect(sendRawEmail.mock.calls[0][1]).toBe(named);
        expect(sendRawEmail.mock.calls[1][1]).toBe(generic);
        expect(sendRawEmail.mock.calls[2][1]).toBe(generic);
      },
    );
  });

  describe('sendDraftNudgeEmail', () => {
    const base = {
      name: 'Jane',
      nudgeNumber: 1,
      submissionUrl: 'https://www.example.com/dashboard/submission',
    };

    it('uses the program in the subject, with a stronger subject for nudge 2', async () => {
      await service.sendDraftNudgeEmail('j@example.com', { ...base, program: 'Korea Youth Summit' });
      await service.sendDraftNudgeEmail('j@example.com', {
        ...base,
        nudgeNumber: 2,
        program: 'Korea Youth Summit',
      });

      expect(sendRawEmail.mock.calls[0][1]).toBe('Complete Your Registration - Korea Youth Summit');
      expect(sendRawEmail.mock.calls[1][1]).toBe(
        'Last Reminder: Complete Your Registration - Korea Youth Summit',
      );
    });

    it('falls back to a generic subject without a program', async () => {
      await service.sendDraftNudgeEmail('j@example.com', { ...base, program: '' });
      await service.sendDraftNudgeEmail('j@example.com', { ...base, nudgeNumber: 2 });

      expect(sendRawEmail.mock.calls[0][1]).toBe('Complete Your Registration');
      expect(sendRawEmail.mock.calls[1][1]).toBe('Last Reminder: Complete Your Registration');
    });

    it('renders without a deadline: no deadline line, no "undefined", no blank greeting', async () => {
      await service.sendDraftNudgeEmail('j@example.com', {
        ...base,
        name: '',
        program: 'Korea Youth Summit',
      });

      const html = sendRawEmail.mock.calls[0][2] as string;
      expect(html).toContain('Hi there,');
      expect(html).toContain('Korea Youth Summit');
      expect(html).toContain('registration fee is required');
      expect(html).toContain('https://www.example.com/dashboard/submission');
      expect(html).not.toContain('Submission deadline');
      expect(html).not.toMatch(/undefined|Hi ,/);
    });

    it('renders the deadline as a WIB calendar date when present', async () => {
      await service.sendDraftNudgeEmail('j@example.com', {
        ...base,
        deadline: '2026-12-20T17:30:00.000Z', // 21 Dec 00:30 WIB
      });

      const html = sendRawEmail.mock.calls[0][2] as string;
      expect(html).toContain('Submission deadline');
      expect(html).toContain('December 21, 2026');
    });
  });

  describe('sendFundingResultEmail', () => {
    const base = {
      name: 'Jane',
      portalUrl: 'https://www.example.com/dashboard',
    };

    it('puts the program in the subject, with a generic fallback', async () => {
      await service.sendFundingResultEmail('j@example.com', {
        ...base,
        decision: 'awarded',
        program: 'Korea Youth Summit',
      });
      await service.sendFundingResultEmail('j@example.com', {
        ...base,
        decision: 'not_awarded',
        program: '',
      });

      expect(sendRawEmail.mock.calls[0][1]).toBe('Your Fully Funded Result - Korea Youth Summit');
      expect(sendRawEmail.mock.calls[1][1]).toBe('Your Fully Funded Result');
    });

    it('awarded: congratulates, points to the portal next steps, links the portal', async () => {
      await service.sendFundingResultEmail('j@example.com', {
        ...base,
        decision: 'awarded',
        program: 'Korea Youth Summit',
      });

      const html = sendRawEmail.mock.calls[0][2] as string;
      expect(html).toContain('Congratulations, Jane!');
      expect(html).toContain('selected for the Fully Funded scheme');
      expect(html).toContain('Your next steps are in the participant portal');
      expect(html).toContain('href="https://www.example.com/dashboard"');
      expect(html).not.toContain('Self-Funded');
      expect(html).not.toMatch(/undefined|Hi ,/);
    });

    it('not awarded: factual, offers Self-Funded, no congratulations', async () => {
      await service.sendFundingResultEmail('j@example.com', {
        ...base,
        decision: 'not_awarded',
        program: 'Korea Youth Summit',
      });

      const html = sendRawEmail.mock.calls[0][2] as string;
      expect(html).toContain('not able to select you for the Fully Funded scheme this time');
      expect(html).toContain('still join the program as a Self-Funded participant');
      expect(html).toContain('details are in your participant portal');
      expect(html).toContain('href="https://www.example.com/dashboard"');
      expect(html).not.toContain('Congratulations');
      expect(html).not.toMatch(/undefined|Hi ,/);
    });

    it.each(['awarded', 'not_awarded'] as const)(
      '%s: falls back to "there" when full_name is blank',
      async (decision) => {
        await service.sendFundingResultEmail('j@example.com', { ...base, name: '', decision });

        const html = sendRawEmail.mock.calls[0][2] as string;
        expect(html).toContain('there');
        expect(html).not.toMatch(/undefined|Hi ,|Congratulations, !/);
      },
    );
  });
});

describe('EmailService transport routing (SES SMTP primary, Resend fallback)', () => {
  const build = (opts: { smtp: boolean; resend: boolean }) => {
    const service = new EmailService({
      get: (key: string) => (key === 'SMTP_HOST' ? 'localhost' : undefined),
    } as unknown as ConfigService);
    const sendMail = jest.fn().mockResolvedValue({ messageId: 'ses-1' });
    const resendSend = jest
      .fn()
      .mockResolvedValue({ data: { id: 'rs-1' }, error: null });
    (service as any).transporter = opts.smtp ? { sendMail } : undefined;
    (service as any).resend = opts.resend
      ? { emails: { send: resendSend } }
      : undefined;
    return { service, sendMail, resendSend };
  };

  it('sends via SMTP and never touches Resend when SMTP succeeds', async () => {
    const { service, sendMail, resendSend } = build({ smtp: true, resend: true });

    await expect(service.sendRawEmail('a@x.com', 'S', '<p>h</p>')).resolves.toEqual({
      messageId: 'ses-1',
    });
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it('logs the subject length, never the rendered subject (it can carry a participant name)', async () => {
    const { service } = build({ smtp: true, resend: false });
    const log = jest.spyOn((service as any).logger, 'log').mockImplementation();

    await service.sendRawEmail('a@x.com', 'Hello Ada Lovelace', '<p>h</p>');

    const line = log.mock.calls.map(([m]) => String(m)).join('\n');
    expect(line).toContain('subjectLength=18');
    expect(line).not.toContain('Ada');
  });

  it('falls back to Resend when SMTP fails', async () => {
    const { service, sendMail, resendSend } = build({ smtp: true, resend: true });
    sendMail.mockRejectedValue(new Error('Throttling: Maximum sending rate exceeded'));

    await service.sendRawEmail('a@x.com', 'S', '<p>h</p>');
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it('rethrows the SMTP error when there is no Resend fallback', async () => {
    const { service, sendMail } = build({ smtp: true, resend: false });
    sendMail.mockRejectedValue(new Error('boom'));

    await expect(service.sendRawEmail('a@x.com', 'S', '<p>h</p>')).rejects.toThrow('boom');
  });

  it('uses Resend alone when SMTP is not configured', async () => {
    const { service, resendSend } = build({ smtp: false, resend: true });

    await service.sendRawEmail('a@x.com', 'S', '<p>h</p>');
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it('pools SMTP connections and caps the send rate under the SES limit', () => {
    const createTransport = nodemailer.createTransport as jest.Mock;
    createTransport.mockClear();

    build({ smtp: true, resend: false });

    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        pool: true,
        maxConnections: EMAIL_SEND_CONCURRENCY,
        rateDelta: 1000,
        rateLimit: SMTP_MAX_MESSAGES_PER_SECOND,
      }),
    );
    expect(SMTP_MAX_MESSAGES_PER_SECOND).toBeLessThan(14);
  });

  it('keeps Resend sends one at a time when the consumer handles messages in parallel', async () => {
    const { service, resendSend } = build({ smtp: false, resend: true });
    let inFlight = 0;
    let maxInFlight = 0;
    resendSend.mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { data: { id: 'rs-1' }, error: null };
    });

    await Promise.all(
      ['a@x.com', 'b@x.com', 'c@x.com'].map((to) =>
        service.sendRawEmail(to, 'S', '<p>h</p>'),
      ),
    );

    expect(resendSend).toHaveBeenCalledTimes(3);
    expect(maxInFlight).toBe(1);
  });

  it('still sends the next Resend mail after one fails', async () => {
    const { service, resendSend } = build({ smtp: false, resend: true });
    resendSend
      .mockRejectedValueOnce(new Error('rate_limit_exceeded'))
      .mockResolvedValue({ data: { id: 'rs-2' }, error: null });

    const [first, second] = await Promise.allSettled([
      service.sendRawEmail('a@x.com', 'S', '<p>h</p>'),
      service.sendRawEmail('b@x.com', 'S', '<p>h</p>'),
    ]);

    expect(first.status).toBe('rejected');
    expect(second.status).toBe('fulfilled');
  });
});

describe('EmailService.sendParticipantReminderEmail', () => {
  const build = () => {
    const service = new EmailService({
      get: (key: string) => (key === 'SMTP_HOST' ? 'localhost' : undefined),
    } as unknown as ConfigService);
    const sendMail = jest.fn().mockResolvedValue({ messageId: 'ses-1' });
    const resendSend = jest.fn().mockResolvedValue({ data: { id: 'rs-1' }, error: null });
    (service as any).transporter = { sendMail };
    (service as any).resend = { emails: { send: resendSend } };
    return { service, sendMail, resendSend };
  };
  const base = {
    subject: 'Hello {{participant_name}}',
    participantName: 'Ada <b>&</b>',
    programName: 'CYS 2026',
    paymentsUrl: 'https://cys.example.com/pay?a=1&b=2',
    brand: { name: 'CYS', websiteUrl: 'https://cys.example.com' },
  };

  it('renders sanitised html with escaped tokens, the real payments href and no Go to Payments button', async () => {
    const { service, sendMail } = build();
    await service.sendParticipantReminderEmail('a@x.com', {
      ...base,
      bodyFormat: 'html',
      body: '<p>Hi {{participant_name}}</p><script>alert(1)</script><a href="{{payments_url}}">Pay</a>',
    });

    const { html } = sendMail.mock.calls[0][0];
    expect(html).toContain('Hi Ada &lt;b&gt;&amp;&lt;/b&gt;');
    expect(html).toContain('href="https://cys.example.com/pay?a=1&amp;b=2"');
    expect(html).toContain('<p style="margin:0 0 12px">Hi');
    expect(html).toContain('style="color:#1C57B3"');
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('Go to Payments');
    expect(sendMail.mock.calls[0][0].subject).toBe('Hello Ada <b>&</b>');
  });

  it('puts footerReason in the footer and keeps the default text otherwise', async () => {
    const { service, sendMail } = build();
    await service.sendParticipantReminderEmail('a@x.com', {
      ...base,
      bodyFormat: 'html',
      body: '<p>x</p>',
      footerReason: 'You are receiving this because you applied to CYS 2026.',
    });
    await service.sendParticipantReminderEmail('a@x.com', { ...base, body: 'x' });

    expect(sendMail.mock.calls[0][0].html).toContain(
      'You are receiving this because you applied to CYS 2026.',
    );
    expect(sendMail.mock.calls[0][0].html).not.toContain('You received this email because you registered');
    expect(sendMail.mock.calls[1][0].html).toContain('You received this email because you registered');
  });

  it('keeps the old plain-text path: escaped text, Go to Payments button, fallback allowed', async () => {
    const { service, sendMail, resendSend } = build();
    sendMail.mockRejectedValue(new Error('ses down'));
    await service.sendParticipantReminderEmail('a@x.com', {
      ...base,
      body: 'Hi {{participant_name}}\n\n<script>x</script>',
    });

    const { html } = resendSend.mock.calls[0][0];
    expect(html).toContain('Hi Ada &lt;b&gt;&amp;&lt;/b&gt;');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('Go to Payments');
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it('with allowFallback false, an SMTP failure rethrows and never calls Resend', async () => {
    const { service, sendMail, resendSend } = build();
    sendMail.mockRejectedValue(new Error('ses down'));

    await expect(
      service.sendParticipantReminderEmail('a@x.com', {
        ...base,
        bodyFormat: 'html',
        body: '<p>x</p>',
        allowFallback: false,
      }),
    ).rejects.toThrow('ses down');
    expect(resendSend).not.toHaveBeenCalled();
  });

  it('maps a mid-session timeout or drop to delivery-unknown and leaves clear failures retryable', async () => {
    const { service, sendMail } = build();
    const smtpError = (message: string, props: Record<string, unknown>) =>
      Object.assign(new Error(message), props);
    const send = () =>
      service.sendParticipantReminderEmail('a@x.com', {
        ...base,
        bodyFormat: 'html',
        body: '<p>x</p>',
        allowFallback: false,
      });

    sendMail.mockRejectedValueOnce(smtpError('Timeout', { code: 'ETIMEDOUT', command: 'CONN' }));
    await expect(send()).rejects.toBeInstanceOf(DeliveryUnknownError);
    sendMail.mockRejectedValueOnce(
      smtpError('Connection closed unexpectedly', { code: 'ECONNECTION', command: 'CONN' }),
    );
    await expect(send()).rejects.toBeInstanceOf(DeliveryUnknownError);

    for (const clear of [
      smtpError('Connection timeout', { code: 'ETIMEDOUT', command: 'CONN' }),
      smtpError('connect ECONNREFUSED', { code: 'ESOCKET', command: 'CONN', syscall: 'connect' }),
      smtpError('Message failed: 550 no', { code: 'EMESSAGE', command: 'DATA', responseCode: 550 }),
      smtpError('Invalid login', { code: 'EAUTH', command: 'AUTH PLAIN', responseCode: 535 }),
    ]) {
      sendMail.mockRejectedValueOnce(clear);
      await expect(send()).rejects.toBe(clear);
    }
  });

  describe('delivery-unknown against a real socket', () => {
    type DropAt = 'ehlo' | 'mail' | 'rcpt' | 'data' | 'after-body';
    // Minimal SMTP server that drops the connection at a chosen phase.
    const startServer = (dropAt: DropAt) =>
      new Promise<{ port: number; close: () => void }>((resolve) => {
        const server = net.createServer((sock) => {
          sock.on('error', () => undefined);
          sock.write('220 fake ESMTP\r\n');
          let buf = '';
          let inData = false;
          sock.on('data', (chunk) => {
            buf += chunk.toString('latin1');
            for (;;) {
              if (inData) {
                const end = buf.indexOf('\r\n.\r\n');
                if (end < 0) return;
                buf = buf.slice(end + 5);
                inData = false;
                if (dropAt === 'after-body') return void sock.destroy();
                sock.write('250 queued\r\n');
                continue;
              }
              const eol = buf.indexOf('\r\n');
              if (eol < 0) return;
              const cmd = buf.slice(0, 4).toUpperCase();
              buf = buf.slice(eol + 2);
              if (cmd === 'EHLO' || cmd === 'HELO') {
                if (dropAt === 'ehlo') return void sock.destroy();
                sock.write('250 fake\r\n');
              } else if (dropAt === cmd.toLowerCase()) {
                return void sock.destroy();
              } else if (cmd === 'DATA') {
                sock.write('354 go\r\n');
                inData = true;
              } else if (cmd === 'QUIT') {
                sock.end('221 bye\r\n');
              } else {
                sock.write('250 ok\r\n');
              }
            }
          });
        });
        server.listen(0, '127.0.0.1', () =>
          resolve({
            port: (server.address() as net.AddressInfo).port,
            close: () => server.close(),
          }),
        );
      });

    const sendThroughDroppingServer = async (dropAt: DropAt) => {
      const server = await startServer(dropAt);
      const service = new EmailService({
        get: (key: string) => (key === 'SMTP_HOST' ? 'localhost' : undefined),
      } as unknown as ConfigService);
      const transporter = nodemailer.createTransport({
        host: '127.0.0.1',
        port: server.port,
        ignoreTLS: true,
        pool: true,
        socketTimeout: 5000,
      });
      (service as any).transporter = trackBodyHandoff(transporter);
      try {
        await service.sendParticipantReminderEmail('a@x.com', {
          ...base,
          bodyFormat: 'html',
          body: '<p>x</p>',
          allowFallback: false,
        });
        throw new Error('expected the send to fail');
      } catch (error) {
        return error;
      } finally {
        transporter.close();
        server.close();
      }
    };

    it.each(['ehlo', 'mail', 'rcpt', 'data'] as const)(
      'keeps a drop at %s, before the body started, retryable',
      async (dropAt) => {
        const error = await sendThroughDroppingServer(dropAt);
        expect(error).not.toBeInstanceOf(DeliveryUnknownError);
        expect((error as { bodySent?: boolean }).bodySent).toBe(false);
      },
    );

    it('reports a drop after the body was sent as delivery unknown', async () => {
      expect(await sendThroughDroppingServer('after-body')).toBeInstanceOf(DeliveryUnknownError);
    });
  });

  it('passes replyTo to both SMTP and Resend', async () => {
    const { service, sendMail, resendSend } = build();
    await service.sendRawEmail('a@x.com', 'S', '<p>h</p>', undefined, { replyTo: 'ops@x.com' });
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ replyTo: 'ops@x.com' }));

    sendMail.mockRejectedValue(new Error('ses down'));
    await service.sendRawEmail('a@x.com', 'S', '<p>h</p>', undefined, { replyTo: 'ops@x.com' });
    expect(resendSend).toHaveBeenCalledWith(expect.objectContaining({ replyTo: 'ops@x.com' }));
  });
});
