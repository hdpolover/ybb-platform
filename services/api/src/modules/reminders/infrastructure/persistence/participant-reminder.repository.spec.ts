// src/modules/reminders/infrastructure/persistence/participant-reminder.repository.spec.ts
import { ParticipantReminderRepository } from './participant-reminder.repository';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';

describe('ParticipantReminderRepository', () => {
  let updateMany: jest.Mock;
  let findUnique: jest.Mock;
  let findMany: jest.Mock;
  let count: jest.Mock;
  let repo: ParticipantReminderRepository;

  beforeEach(() => {
    updateMany = jest.fn().mockResolvedValue({ count: 1 });
    findUnique = jest.fn().mockResolvedValue({ id: 'rem-1' });
    findMany = jest.fn().mockResolvedValue([{ id: 'rem-1' }]);
    count = jest.fn().mockResolvedValue(0);
    repo = new ParticipantReminderRepository({
      participantReminder: { updateMany, findUnique, findMany, count },
    } as unknown as PrismaService);
  });

  describe('claimForSending', () => {
    it('guards the transition on status = scheduled', async () => {
      await repo.claimForSending('rem-1');

      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'rem-1', status: 'scheduled' },
        data: { status: 'sending', dispatchedAt: expect.any(Date), audienceCount: null, failureReason: null },
      });
    });

    it('returns null when the row was not in `scheduled` — cancelled, or already claimed', async () => {
      updateMany.mockResolvedValue({ count: 0 });

      await expect(repo.claimForSending('rem-1')).resolves.toBeNull();
      expect(findUnique).not.toHaveBeenCalled();
    });

    it('cannot resurrect a reminder stuck in `sending`', async () => {
      // The where clause pins status to 'scheduled', so a crashed mid-send row
      // matches nothing here no matter how often the cron fires.
      updateMany.mockResolvedValue({ count: 0 });
      await expect(repo.claimForSending('rem-1')).resolves.toBeNull();
    });
  });

  describe('cancelIfNotSending', () => {
    it('cancels anything not yet finished, including an email mid-drip (sending)', async () => {
      await repo.cancelIfNotSending('rem-1');

      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'rem-1', status: { in: ['draft', 'scheduled', 'failed', 'sending'] } },
        data: { status: 'cancelled', cancelledAt: expect.any(Date) },
      });
    });

    it('reports failure for an email that is already sent or cancelled', async () => {
      updateMany.mockResolvedValue({ count: 0 });

      await expect(repo.cancelIfNotSending('rem-1')).resolves.toBeNull();
    });
  });

  describe('updateIfEditable', () => {
    it('refuses to edit anything already sending, sent or cancelled', async () => {
      await repo.updateIfEditable('rem-1', { subject: 'New' });

      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'rem-1', status: { in: ['draft', 'scheduled', 'failed'] } },
        data: { subject: 'New' },
      });
    });
  });

  describe('updateIfEditable filters', () => {
    it('writes filters as JSON and omits the key when not edited', async () => {
      await repo.updateIfEditable('rem-1', { filters: { country: 'ID' }, confirmedCount: null });

      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { filters: { country: 'ID' }, confirmedCount: null } }),
      );
    });
  });

  describe('updateIfEditable optimistic guard', () => {
    it('adds the read updatedAt to the where clause when given', async () => {
      const seen = new Date('2026-12-01T00:00:00Z');
      await repo.updateIfEditable('rem-1', { subject: 'x' }, seen);

      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'rem-1', updatedAt: seen }) }),
      );
    });
  });

  describe('markSent', () => {
    it('closes out only a reminder currently in `sending`', async () => {
      await repo.markSent('rem-1', 0);

      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'rem-1', status: 'sending' },
        data: { status: 'sent', sentAt: expect.any(Date), audienceCount: 0 },
      });
    });
  });

  describe('findByProgram', () => {
    it('paginates with skip/take derived from page and limit', async () => {
      await repo.findByProgram('prog-1', { page: 3, limit: 10 });

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 20, take: 10 }),
      );
    });

    it('returns the true total alongside the page of rows', async () => {
      count.mockResolvedValue(47);
      findMany.mockResolvedValue([{ id: 'rem-1' }, { id: 'rem-2' }]);

      const result = await repo.findByProgram('prog-1', { page: 1, limit: 20 });

      expect(result).toEqual({ rows: [{ id: 'rem-1' }, { id: 'rem-2' }], total: 47 });
    });

    it('filters by status when given', async () => {
      await repo.findByProgram('prog-1', { page: 1, limit: 20, status: 'scheduled' });

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { programId: 'prog-1', status: 'scheduled' },
        }),
      );
      expect(count).toHaveBeenCalledWith({
        where: { programId: 'prog-1', status: 'scheduled' },
      });
    });

    it('filters by a case-insensitive subject substring when search is given', async () => {
      await repo.findByProgram('prog-1', { page: 1, limit: 20, search: 'Fee' });

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            programId: 'prog-1',
            subject: { contains: 'Fee', mode: 'insensitive' },
          },
        }),
      );
    });

    it('omits status and search from the where clause when neither is given', async () => {
      await repo.findByProgram('prog-1', { page: 1, limit: 20 });

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { programId: 'prog-1' } }),
      );
    });
  });

  describe('findDueIds', () => {
    it('only ever selects scheduled reminders whose send time has passed', async () => {
      const now = new Date('2026-09-09T01:00:00.000Z');

      await repo.findDueIds(now, 20);

      expect(findMany).toHaveBeenCalledWith({
        where: { status: 'scheduled', scheduledAt: { not: null, lte: now } },
        select: { id: true },
        orderBy: { scheduledAt: 'asc' },
        take: 20,
      });
    });
  });

  describe('markFailed', () => {
    it('records the reason, guarded on sending, via updateMany', async () => {
      await repo.markFailed('rem-1', 'Audience of 20001 is over the 20000 limit');

      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'rem-1', status: 'sending' },
        data: { status: 'failed', failureReason: 'Audience of 20001 is over the 20000 limit' },
      });
    });
  });

  describe('findSendingIds', () => {
    it('selects only sending emails, oldest first', async () => {
      findMany.mockResolvedValue([{ id: 'rem-1' }]);

      expect(await repo.findSendingIds(20)).toEqual(['rem-1']);
      expect(findMany).toHaveBeenCalledWith({
        where: { status: 'sending' },
        select: { id: true },
        orderBy: { dispatchedAt: 'asc' },
        take: 20,
      });
    });
  });
});
