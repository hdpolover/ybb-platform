// src/modules/reminders/application/services/participant-reminder.service.spec.ts
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ParticipantReminderService } from './participant-reminder.service';
import { ParticipantReminderRepository } from '../../infrastructure/persistence/participant-reminder.repository';
import { ParticipantReminderSendRepository } from '../../infrastructure/persistence/participant-reminder-send.repository';
import { ParticipantEmailAudienceService } from './participant-email-audience.service';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';

const FUTURE = '2099-01-01T08:00:00+07:00';
const PAST = '2020-01-01T08:00:00+07:00';

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'rem-1',
  programId: 'prog-1',
  filters: {},
  subject: 'Subject',
  body: 'Body',
  scheduledAt: new Date(FUTURE),
  status: 'scheduled',
  dispatchedAt: null,
  sentAt: null,
  cancelledAt: null,
  audienceCount: null,
  confirmedCount: 2,
  failureReason: null,
  createdAt: new Date(),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  ...overrides,
});

function build(program: Record<string, unknown> = {}) {
  const create = jest.fn().mockImplementation((data) => Promise.resolve(row(data)));
  const findById = jest.fn().mockResolvedValue(row());
  const cancelIfNotSending = jest.fn().mockResolvedValue(row({ status: 'cancelled', cancelledAt: new Date() }));
  const updateIfEditable = jest.fn().mockImplementation((_id, data) => Promise.resolve(row(data)));
  const findByProgram = jest.fn().mockResolvedValue({ rows: [], total: 0 });
  const cancelQueued = jest.fn().mockResolvedValue(undefined);

  const count = jest.fn().mockResolvedValue(2);
  const preview = jest.fn().mockResolvedValue({
    count: 2,
    members: [{ participantName: 'Ada <b>Lovelace' }],
    listLimit: 200,
  });
  const audience = { count, preview } as unknown as ParticipantEmailAudienceService;
  const prisma = {
    program: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'prog-1',
        name: 'CYS 2026',
        fundingResultsAnnouncedAt: null,
        brand: { websiteUrl: 'https://brand.test', landingUrl: null },
        ...program,
      }),
    },
    participantApplication: { findMany: jest.fn().mockResolvedValue([]) },
  };

  const service = new ParticipantReminderService(
    prisma as unknown as PrismaService,
    { create, findById, cancelIfNotSending, updateIfEditable, findByProgram } as unknown as ParticipantReminderRepository,
    {
      cancelQueued,
      findByReminder: jest.fn().mockResolvedValue([]),
      summariseByReminderIds: jest.fn().mockResolvedValue([]),
    } as unknown as ParticipantReminderSendRepository,
    audience,
  );

  return { service, create, findById, cancelIfNotSending, cancelQueued, updateIfEditable, findByProgram, count, preview, prisma };
}

const base = { filters: {}, subject: 'S', body: '<p>B</p>' };

describe('ParticipantReminderService', () => {
  describe('create', () => {
    it('saves a draft without counting the audience or checking the cap', async () => {
      const { service, create, count } = build();

      const reminder = await service.create('prog-1', base, 'admin-1');

      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'draft', scheduledAt: null, confirmedCount: null }),
      );
      expect(count).not.toHaveBeenCalled();
      expect(reminder.status).toBe('draft');
    });

    it('sendNow schedules at ~now and stores the confirmed count', async () => {
      const { service, create } = build();
      const before = Date.now();

      await service.create('prog-1', { ...base, sendNow: true, expectedCount: 2 }, 'a');

      const data = create.mock.calls[0][0];
      expect(data.status).toBe('scheduled');
      expect(data.confirmedCount).toBe(2);
      expect(Math.abs(data.scheduledAt.getTime() - before)).toBeLessThan(5000);
    });

    it('schedules a future send time', async () => {
      const { service, create } = build();

      await service.create('prog-1', { ...base, scheduledAt: FUTURE, expectedCount: 2 }, 'a');

      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'scheduled', scheduledAt: new Date(FUTURE) }),
      );
    });

    it('rejects a send time in the past', async () => {
      const { service } = build();

      await expect(
        service.create('prog-1', { ...base, scheduledAt: PAST, expectedCount: 2 }, 'a'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects sendNow together with scheduledAt', async () => {
      const { service } = build();

      await expect(
        service.create('prog-1', { ...base, sendNow: true, scheduledAt: FUTURE, expectedCount: 2 }, 'a'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each([{ sendNow: true }, { scheduledAt: FUTURE }])('400s %j without expectedCount', async (extra) => {
      const { service, create } = build();

      await expect(service.create('prog-1', { ...base, ...extra }, 'a')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(create).not.toHaveBeenCalled();
    });

    it('409s AUDIENCE_CHANGED with the fresh count when expectedCount is stale', async () => {
      const { service, count } = build();
      count.mockResolvedValue(7);

      const err = await service
        .create('prog-1', { ...base, sendNow: true, expectedCount: 2 }, 'a')
        .catch((e) => e);

      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toEqual(expect.objectContaining({ code: 'AUDIENCE_CHANGED', count: 7 }));
    });

    it('400s a large audience without acknowledgement, and allows it with one', async () => {
      const { service, count, create } = build();
      count.mockResolvedValue(1500);

      await expect(
        service.create('prog-1', { ...base, sendNow: true, expectedCount: 1500 }, 'a'),
      ).rejects.toBeInstanceOf(BadRequestException);
      await service.create('prog-1', { ...base, sendNow: true, expectedCount: 1500, acknowledgedLargeAudience: true }, 'a');
      count.mockResolvedValue(1000); // exactly the threshold needs no acknowledgement
      await service.create('prog-1', { ...base, sendNow: true, expectedCount: 1000 }, 'a');
      expect(create).toHaveBeenCalledTimes(2);
    });

    it('400s an audience over 20,000 even when acknowledged', async () => {
      const { service, count } = build();
      count.mockResolvedValue(20001);

      await expect(
        service.create('prog-1', { ...base, sendNow: true, expectedCount: 20001, acknowledgedLargeAudience: true }, 'a'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('stores the body sanitised', async () => {
      const { service, create } = build();

      await service.create('prog-1', { ...base, body: '<p>hi</p><script>alert(1)</script>' }, 'a');

      expect(create.mock.calls[0][0].body).not.toContain('<script');
      expect(create.mock.calls[0][0].body).toContain('<p>hi</p>');
    });

    it('rejects an FF filter before the announcement on schedule, but allows it in a draft', async () => {
      const { service, create } = build();
      const filters = { fundingDecision: 'awarded' as const };

      await expect(
        service.create('prog-1', { ...base, filters, sendNow: true, expectedCount: 2 }, 'a'),
      ).rejects.toBeInstanceOf(BadRequestException);
      await service.create('prog-1', { ...base, filters }, 'a');
      expect(create).toHaveBeenCalledTimes(1);
    });

    it('allows an FF filter once results are announced', async () => {
      const { service, create } = build({ fundingResultsAnnouncedAt: new Date('2020-01-01') });

      await service.create('prog-1', { ...base, filters: { fundingDecision: 'awarded' }, sendNow: true, expectedCount: 2 }, 'a');

      expect(create).toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('409s when the reminder was claimed between the read and the write', async () => {
      const { service, updateIfEditable } = build();
      updateIfEditable.mockResolvedValue(null);

      await expect(service.update('prog-1', 'rem-1', { subject: 'New' })).rejects.toBeInstanceOf(ConflictException);
    });

    it.each(['sending', 'sent', 'cancelled'])('refuses to edit a %s reminder', async (status) => {
      const { service, findById } = build();
      findById.mockResolvedValue(row({ status }));

      await expect(service.update('prog-1', 'rem-1', { subject: 'New' })).rejects.toBeInstanceOf(ConflictException);
    });

    it('returns to draft when scheduledAt is explicitly null', async () => {
      const { service, updateIfEditable } = build();

      await service.update('prog-1', 'rem-1', { scheduledAt: null });

      expect(updateIfEditable).toHaveBeenCalledWith(
        'rem-1',
        { status: 'draft', scheduledAt: null, confirmedCount: null, failureReason: null },
        expect.any(Date),
      );
    });

    it('keeps a scheduled email scheduled when only subject/body change', async () => {
      const { service, updateIfEditable } = build();

      await service.update('prog-1', 'rem-1', { subject: 'New', body: '<p>x</p><script>y</script>' });

      expect(updateIfEditable).toHaveBeenCalledWith('rem-1', { subject: 'New', body: '<p>x</p>' }, expect.any(Date));
    });

    it('editing filters on a scheduled email drops it back to draft', async () => {
      const { service, updateIfEditable, count } = build();

      await service.update('prog-1', 'rem-1', { filters: { country: 'ID' } });

      expect(updateIfEditable).toHaveBeenCalledWith(
        'rem-1',
        { filters: { country: 'ID' }, status: 'draft', scheduledAt: null, confirmedCount: null, failureReason: null },
        expect.any(Date),
      );
      expect(count).not.toHaveBeenCalled();
    });

    it('editing filters and rescheduling in one request checks the new filters', async () => {
      const { service, updateIfEditable, count } = build();
      count.mockResolvedValue(3);

      await service.update('prog-1', 'rem-1', {
        filters: { country: 'ID' },
        scheduledAt: FUTURE,
        expectedCount: 3,
      });

      expect(count).toHaveBeenCalledWith('prog-1', { country: 'ID' });
      expect(updateIfEditable).toHaveBeenCalledWith(
        'rem-1',
        expect.objectContaining({ status: 'scheduled', confirmedCount: 3, scheduledAt: new Date(FUTURE) }),
        expect.any(Date),
      );
    });

    it('lets a failed email be rescheduled, clearing the failure reason', async () => {
      const { service, findById, updateIfEditable } = build();
      findById.mockResolvedValue(row({ status: 'failed', failureReason: 'held', scheduledAt: null }));

      await service.update('prog-1', 'rem-1', { sendNow: true, expectedCount: 2 });

      expect(updateIfEditable).toHaveBeenCalledWith(
        'rem-1',
        expect.objectContaining({ status: 'scheduled', confirmedCount: 2, failureReason: null }),
        expect.any(Date),
      );
    });

    it('writes only against the updatedAt it read, and 409s when another admin saved first', async () => {
      const { service, updateIfEditable } = build();
      await service.update('prog-1', 'rem-1', { subject: 'New' });
      expect(updateIfEditable).toHaveBeenCalledWith('rem-1', expect.anything(), new Date('2026-12-01T00:00:00Z'));

      updateIfEditable.mockResolvedValue(null); // the guarded UPDATE matched nothing
      await expect(service.update('prog-1', 'rem-1', { filters: { country: 'ID' } })).rejects.toBeInstanceOf(ConflictException);
    });

    it('rescheduling without expectedCount is a 400', async () => {
      const { service } = build();

      await expect(service.update('prog-1', 'rem-1', { scheduledAt: FUTURE })).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('cancel', () => {
    it('cancels a scheduled reminder', async () => {
      const { service, cancelIfNotSending, cancelQueued } = build();

      const cancelled = await service.cancel('prog-1', 'rem-1');

      expect(cancelIfNotSending).toHaveBeenCalledWith('rem-1');
      expect(cancelQueued).toHaveBeenCalledWith('rem-1');
      expect(cancelled.status).toBe('cancelled');
    });

    it('409s rather than reporting success once the email is already sent or cancelled', async () => {
      const { service, cancelIfNotSending, cancelQueued } = build();
      cancelIfNotSending.mockResolvedValue(null);

      await expect(service.cancel('prog-1', 'rem-1')).rejects.toBeInstanceOf(ConflictException);
      expect(cancelQueued).not.toHaveBeenCalled();
    });

    it('refuses to touch a reminder belonging to another program', async () => {
      const { service, findById } = build();
      findById.mockResolvedValue({ id: 'rem-1', programId: 'other-program' });

      await expect(service.cancel('prog-1', 'rem-1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('previewMessage', () => {
    it('renders tokens (escaped) against the first member and the real payments url', async () => {
      const { service, preview } = build();

      const result = await service.previewMessage(
        'prog-1',
        'Fee for {{program_name}} <{{participant_name}}>',
        '<p>Hi {{participant_name}}</p><a href="{{payments_url}}">pay</a><script>x</script>',
        { country: 'ID' },
      );

      expect(preview).toHaveBeenCalledWith('prog-1', { country: 'ID' }, 1);
      expect(result.preview?.subject).toBe('Fee for CYS 2026 <Ada <b>Lovelace>');
      expect(result.preview?.body).toContain('Hi Ada &lt;b&gt;Lovelace');
      expect(result.preview?.body).toContain('https://brand.test/dashboard/payments');
      expect(result.preview?.body).not.toContain('<script');
      expect(result.count).toBe(2);
    });
  });

  describe('previewAudience', () => {
    it('returns the count and capped member list for the filters', async () => {
      const { service, preview } = build();

      const result = await service.previewAudience('prog-1', { status: 'submitted' as never });

      expect(preview).toHaveBeenCalledWith('prog-1', { status: 'submitted' });
      expect(result).toEqual(expect.objectContaining({ count: 2, listLimit: 200 }));
    });
  });

  describe('get', () => {
    it('resolves recipient names from personal_data, falling back to the address', async () => {
      const { service, prisma } = build();
      const sends = [
        { participantId: 'p1', email: 'a@x.test', status: 'sent', providerMessageId: null, errorMessage: null, attemptCount: 1, sentAt: null },
        { participantId: 'p2', email: 'b@x.test', status: 'sent', providerMessageId: null, errorMessage: null, attemptCount: 1, sentAt: null },
      ];
      (service as unknown as { sendRepo: { findByReminder: jest.Mock } }).sendRepo.findByReminder.mockResolvedValue(sends);
      prisma.participantApplication.findMany.mockResolvedValue([
        { participantId: 'p1', personalData: { full_name: 'Real Name' }, participant: { fullName: '' } },
        { participantId: 'p2', personalData: null, participant: { fullName: '' } },
      ]);

      const detail = await service.get('prog-1', 'rem-1');

      expect(detail.recipients.map((r) => r.participantName)).toEqual(['Real Name', 'b@x.test']);
    });
  });

  describe('list', () => {
    it('returns the pagination meta the admin dashboard reads', async () => {
      const { service, findByProgram } = build();
      findByProgram.mockResolvedValue({ rows: [], total: 47 });

      const result = await service.list('prog-1', { page: 2, limit: 10 });

      expect(result.meta).toEqual({ total: 47, page: 2, limit: 10, totalPages: 5 });
      expect(findByProgram).toHaveBeenCalledWith('prog-1', { page: 2, limit: 10, status: undefined, search: undefined });
    });

    it('defaults a malformed page to 1 and clamps limit to 100', async () => {
      const { service, findByProgram } = build();

      await service.list('prog-1', { limit: 500, page: Number('nope') });

      expect(findByProgram).toHaveBeenCalledWith('prog-1', expect.objectContaining({ page: 1, limit: 100 }));
    });

    it('passes a valid status through, drops a bogus one, trims blank search', async () => {
      const { service, findByProgram } = build();

      await service.list('prog-1', { status: 'failed' });
      await service.list('prog-1', { status: 'bogus', search: '   ' });

      expect(findByProgram).toHaveBeenNthCalledWith(1, 'prog-1', expect.objectContaining({ status: 'failed' }));
      expect(findByProgram).toHaveBeenNthCalledWith(2, 'prog-1', expect.objectContaining({ status: undefined, search: undefined }));
    });
  });
});
