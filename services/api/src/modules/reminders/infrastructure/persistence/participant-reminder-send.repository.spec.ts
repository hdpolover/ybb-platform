// src/modules/reminders/infrastructure/persistence/participant-reminder-send.repository.spec.ts
import { ParticipantReminderSendRepository } from './participant-reminder-send.repository';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';

describe('ParticipantReminderSendRepository', () => {
  let sendMock: { createMany: jest.Mock; findMany: jest.Mock; updateMany: jest.Mock; count: jest.Mock };
  let appFindMany: jest.Mock;
  let repo: ParticipantReminderSendRepository;

  beforeEach(() => {
    sendMock = {
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
    };
    appFindMany = jest.fn().mockResolvedValue([]);
    repo = new ParticipantReminderSendRepository({
      participantReminderSend: sendMock,
      participantApplication: { findMany: appFindMany },
    } as unknown as PrismaService);
  });

  it('insertQueued writes queued rows, skipping duplicates, in chunks', async () => {
    const recipients = Array.from({ length: 5001 }, (_, i) => ({
      participantId: `p-${i}`,
      userId: `u-${i}`,
      email: `p${i}@example.com`,
      fullName: 'X',
    }));

    await repo.insertQueued('rem-1', 'prog-1', recipients);

    expect(sendMock.createMany).toHaveBeenCalledTimes(2);
    const [first] = sendMock.createMany.mock.calls[0];
    expect(first.skipDuplicates).toBe(true);
    expect(first.data).toHaveLength(5000);
    expect(first.data[0]).toMatchObject({ reminderId: 'rem-1', programId: 'prog-1', status: 'queued' });
  });

  it('takeQueued only hands out queued rows of an email that is still sending, with the personal_data name', async () => {
    sendMock.findMany.mockResolvedValue([
      { programId: 'prog-1', participantId: 'p-1', userId: 'u-1', email: 'a@example.com' },
      { programId: 'prog-1', participantId: 'p-2', userId: 'u-2', email: 'b@example.com' },
    ]);
    appFindMany.mockResolvedValue([
      { participantId: 'p-1', personalData: { full_name: 'Ada Lovelace' }, participant: { fullName: '' } },
      { participantId: 'p-2', personalData: {}, participant: { fullName: '' } },
    ]);

    const batch = await repo.takeQueued('rem-1', 200);

    expect(sendMock.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { reminderId: 'rem-1', status: 'queued', reminder: { status: 'sending' } },
        take: 200,
      }),
    );
    expect(batch.map((r) => r.fullName)).toEqual(['Ada Lovelace', 'Participant']);
  });

  it('markPublished only flips rows that are still queued', async () => {
    await repo.markPublished('rem-1', ['p-1']);

    expect(sendMock.updateMany).toHaveBeenCalledWith({
      where: { reminderId: 'rem-1', participantId: { in: ['p-1'] }, status: 'queued' },
      data: { status: 'pending' },
    });
  });

  it('cancelQueued cancels queued rows and leaves pending ones alone', async () => {
    await repo.cancelQueued('rem-1');

    expect(sendMock.updateMany).toHaveBeenCalledWith({
      where: { reminderId: 'rem-1', status: 'queued' },
      data: { status: 'cancelled' },
    });
  });

  it('recordResult only moves pending rows, so a late result cannot revive a cancelled one', async () => {
    await repo.recordResult({ reminderId: 'rem-1', participantId: 'p-1', providerMessageId: 'm-1', error: null });

    expect(sendMock.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { reminderId: 'rem-1', participantId: 'p-1', status: 'pending' } }),
    );
  });
});
