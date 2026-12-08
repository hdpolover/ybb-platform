// src/modules/reminders/application/services/participant-reminder.service.log.spec.ts
// Detail, paged delivery log and create idempotency of ParticipantReminderService.
import { Prisma } from '@prisma/client';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { base, build, row } from './participant-reminder.service.test-kit';

describe('ParticipantReminderService (detail, delivery log, idempotent create)', () => {
  describe('get', () => {
    it('returns the summary and hasSendLog, with recipients kept as an empty array', async () => {
      const { service } = build();

      const detail = await service.get('prog-1', 'rem-1');

      expect(detail).toEqual(expect.objectContaining({ hasSendLog: false, createdBy: { id: 'user-1', name: 'Ada Admin' } }));
      expect(detail.recipients).toEqual([]); // deprecated, kept empty so the pre-paging dashboard does not crash
    });
  });

  describe('getRecipients', () => {
    const send = (participantId: string, email: string) => ({
      participantId, email, status: 'sent', providerMessageId: null, errorMessage: null, attemptCount: 1, sentAt: null,
    });

    it('resolves names from personal_data, falling back to the address, and returns meta', async () => {
      const { service, prisma, findPageByReminder } = build();
      findPageByReminder.mockResolvedValue({ rows: [send('p1', 'a@x.test'), send('p2', 'b@x.test')], total: 120 });
      prisma.participantApplication.findMany.mockResolvedValue([
        { participantId: 'p1', personalData: { full_name: 'Real Name' }, participant: { fullName: '' } },
        { participantId: 'p2', personalData: null, participant: { fullName: '' } },
      ]);

      const page = await service.getRecipients('prog-1', 'rem-1', { page: 2, limit: 50 });

      expect(page.items.map((r) => r.participantName)).toEqual(['Real Name', 'b@x.test']);
      expect(page.meta).toEqual({ total: 120, page: 2, limit: 50, totalPages: 3 });
    });

    it('defaults to 50, caps limit at 100, and falls back on a malformed page', async () => {
      const { service, findPageByReminder } = build();

      await service.getRecipients('prog-1', 'rem-1');
      await service.getRecipients('prog-1', 'rem-1', { limit: 5000, page: Number('nope') });

      expect(findPageByReminder).toHaveBeenNthCalledWith(1, 'rem-1', { page: 1, limit: 50, status: undefined });
      expect(findPageByReminder).toHaveBeenNthCalledWith(2, 'rem-1', { page: 1, limit: 100, status: undefined });
    });

    it('passes a valid send status through and 400s a bogus one without querying', async () => {
      const { service, findPageByReminder } = build();

      await service.getRecipients('prog-1', 'rem-1', { status: 'failed' });
      await expect(service.getRecipients('prog-1', 'rem-1', { status: 'bogus' })).rejects.toBeInstanceOf(BadRequestException);

      expect(findPageByReminder).toHaveBeenCalledTimes(1);
      expect(findPageByReminder).toHaveBeenCalledWith('rem-1', expect.objectContaining({ status: 'failed' }));
    });

    it("404s for another program's email without reading its log", async () => {
      const { service, findById, findPageByReminder } = build();
      findById.mockResolvedValue(row({ programId: 'prog-other' }));

      await expect(service.getRecipients('prog-1', 'rem-1')).rejects.toBeInstanceOf(NotFoundException);
      expect(findPageByReminder).not.toHaveBeenCalled();
    });
  });

  describe('create idempotency', () => {
    const KEY = '11111111-1111-4111-8111-111111111111';

    it('passes the key to the repository on first use', async () => {
      const { service, create } = build();

      await service.create('prog-1', { ...base, clientRequestId: KEY }, 'user-1');

      expect(create).toHaveBeenCalledWith(expect.objectContaining({ clientRequestId: KEY }));
    });

    it('returns the saved email for a repeated key in the same program, creating nothing', async () => {
      const { service, create, findByClientRequestId } = build();
      findByClientRequestId.mockResolvedValue(row({ id: 'saved-1', subject: 'S', body: '<p>B</p>' }));

      const result = await service.create('prog-1', { ...base, clientRequestId: KEY }, 'user-1');

      expect(result.id).toBe('saved-1');
      expect(create).not.toHaveBeenCalled();
    });

    it('409s a repeated key whose subject, body or filters changed, rather than returning the old row', async () => {
      const { service, create, findByClientRequestId } = build();
      findByClientRequestId.mockResolvedValue(row({ subject: base.subject, body: '<p>B</p>', filters: {} }));

      for (const change of [{ subject: 'Other' }, { body: '<p>Other</p>' }, { filters: { status: 'submitted' as never } }]) {
        await expect(
          service.create('prog-1', { ...base, ...change, clientRequestId: KEY }, 'user-1'),
        ).rejects.toThrow('already saved from this window');
      }
      await expect(service.create('prog-1', { ...base, clientRequestId: KEY }, 'user-1')).resolves.toBeDefined();
      expect(create).not.toHaveBeenCalled();
    });

    it('409s when the key belongs to a different program', async () => {
      const { service, create, findByClientRequestId } = build();
      findByClientRequestId.mockResolvedValue(row({ programId: 'prog-other' }));

      await expect(service.create('prog-1', { ...base, clientRequestId: KEY }, 'user-1')).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(create).not.toHaveBeenCalled();
    });

    it('returns the winner when a parallel retry trips the unique index (P2002)', async () => {
      const { service, create, findByClientRequestId } = build();
      create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }));
      findByClientRequestId.mockResolvedValueOnce(null).mockResolvedValueOnce(row({ id: 'winner', subject: 'S', body: '<p>B</p>' }));

      const result = await service.create('prog-1', { ...base, clientRequestId: KEY }, 'user-1');

      expect(result.id).toBe('winner');
    });
  });
});
