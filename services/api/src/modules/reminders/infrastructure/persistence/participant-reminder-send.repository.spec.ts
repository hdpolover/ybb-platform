// src/modules/reminders/infrastructure/persistence/participant-reminder-send.repository.spec.ts
import { ParticipantReminderSendRepository } from './participant-reminder-send.repository';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { PrismaReadService } from '@shared/infrastructure/prisma/prisma-read.service';
import { ACTIVE_PARTICIPANT_WHERE } from '@shared/utils/active-participant.filter';

describe('ParticipantReminderSendRepository', () => {
  let deleteMany: jest.Mock;
  let sendMock: { deleteMany?: jest.Mock; createMany: jest.Mock; findMany: jest.Mock; updateMany: jest.Mock; count: jest.Mock };
  let appFindMany: jest.Mock;
  let reminderUpdateMany: jest.Mock;
  let transaction: jest.Mock;
  let repo: ParticipantReminderSendRepository;

  beforeEach(() => {
    sendMock = {
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
    };
    deleteMany = jest.fn().mockResolvedValue({ count: 0 });
    sendMock.deleteMany = deleteMany;
    appFindMany = jest.fn().mockResolvedValue([]);
    reminderUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prismaStub = {
      participantReminderSend: sendMock,
      participantReminder: { updateMany: reminderUpdateMany },
    };
    transaction = jest.fn(async (fn: (tx: typeof prismaStub) => Promise<unknown>) => fn(prismaStub));
    repo = new ParticipantReminderSendRepository(
      { ...prismaStub, $transaction: transaction } as unknown as PrismaService,
      { participantApplication: { findMany: appFindMany } } as unknown as PrismaReadService,
    );
  });

  const recipientsOf = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      participantId: `p-${i}`,
      userId: `u-${i}`,
      email: `p${i}@example.com`,
      fullName: 'X',
    }));

  it('queueAudience clears stale queued rows, inserts in chunks and sets audienceCount, all in one transaction', async () => {
    await repo.queueAudience('rem-1', 'prog-1', recipientsOf(5001));

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(transaction.mock.calls[0][1]).toEqual({ timeout: 60_000, maxWait: 10_000 });
    expect(deleteMany).toHaveBeenCalledWith({
      where: { reminderId: 'rem-1', status: { in: ['queued', 'cancelled', 'failed'] } }, // sent and pending rows stay
    });
    expect(deleteMany.mock.invocationCallOrder[0]).toBeLessThan(sendMock.createMany.mock.invocationCallOrder[0]);
    expect(sendMock.createMany).toHaveBeenCalledTimes(2);
    const [first] = sendMock.createMany.mock.calls[0];
    expect(first.skipDuplicates).toBe(true);
    expect(first.data).toHaveLength(5000);
    expect(first.data[0]).toMatchObject({ reminderId: 'rem-1', programId: 'prog-1', status: 'queued' });
    expect(reminderUpdateMany).toHaveBeenCalledWith({
      where: { id: 'rem-1', status: 'sending' },
      data: { audienceCount: 5001 },
    });
  });

  it('queueAudience throws (so the transaction rolls back) when the email was cancelled meanwhile', async () => {
    reminderUpdateMany.mockResolvedValue({ count: 0 });

    await expect(repo.queueAudience('rem-1', 'prog-1', recipientsOf(3))).rejects.toThrow('no longer sending');
  });

  it('queueAudience propagates a failing chunk without writing audienceCount', async () => {
    sendMock.createMany.mockResolvedValueOnce({ count: 5000 }).mockRejectedValueOnce(new Error('chunk 2'));

    await expect(repo.queueAudience('rem-1', 'prog-1', recipientsOf(5001))).rejects.toThrow('chunk 2');
    expect(reminderUpdateMany).not.toHaveBeenCalled();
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
    expect(batch.recipients.map((r) => r.fullName)).toEqual(['Ada Lovelace', 'Participant']);
    expect(batch.participantIds).toEqual(['p-1', 'p-2']);
  });

  it('takeQueued keeps the full batch identity but drops and cancels people who are no longer active', async () => {
    sendMock.findMany.mockResolvedValue([
      { programId: 'prog-1', participantId: 'p-1', userId: 'u-1', email: 'a@example.com' },
      { programId: 'prog-1', participantId: 'p-2', userId: 'u-2', email: 'b@example.com' },
    ]);
    // the active-participant filter in the application query leaves p-2 out
    appFindMany.mockResolvedValue([{ participantId: 'p-1', personalData: {}, participant: { fullName: 'Ada' } }]);

    const batch = await repo.takeQueued('rem-1', 200);

    expect(appFindMany.mock.calls[0][0].where.participant).toEqual(ACTIVE_PARTICIPANT_WHERE);
    expect(batch.participantIds).toEqual(['p-1', 'p-2']);
    expect(batch.recipients.map((r) => r.participantId)).toEqual(['p-1']);
    expect(sendMock.updateMany).toHaveBeenCalledWith({
      where: { reminderId: 'rem-1', participantId: { in: ['p-2'] }, status: 'queued' },
      data: { status: 'cancelled' },
    });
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

  it('recordResult moves only queued or pending rows, so a late result cannot revive a cancelled one', async () => {
    await repo.recordResult({ reminderId: 'rem-1', participantId: 'p-1', providerMessageId: 'm-1', error: null });

    expect(sendMock.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { reminderId: 'rem-1', participantId: 'p-1', status: { in: ['queued', 'pending'] } } }),
    );
  });
});
