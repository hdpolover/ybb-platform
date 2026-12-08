// src/modules/reminders/application/services/participant-reminder-dispatch.breaker.spec.ts
import { ParticipantReminderDispatchService } from './participant-reminder-dispatch.service';
import { isDeliveryFailing } from './reminder-claim-rules';
import { ParticipantReminderRepository } from '../../infrastructure/persistence/participant-reminder.repository';
import { ParticipantReminderSendRepository } from '../../infrastructure/persistence/participant-reminder-send.repository';
import { ParticipantEmailAudienceService } from './participant-email-audience.service';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { RabbitMQProducerService } from '@shared/infrastructure/rabbitmq/rabbitmq-producer.service';
import { CronLockService } from '@shared/infrastructure/database/cron-lock.service';

describe('isDeliveryFailing', () => {
  it('trips at 100 resolved with more than half failed, not below 100 or at exactly 50%', () => {
    expect(isDeliveryFailing(30, 70)).toBe(true);
    expect(isDeliveryFailing(0, 99)).toBe(false); // 99 resolved
    expect(isDeliveryFailing(50, 50)).toBe(false); // exactly 50%
    expect(isDeliveryFailing(49, 51)).toBe(true);
  });
});

describe('ParticipantReminderDispatchService drip breaker and inactive recipients', () => {
  const NOW = new Date('2026-12-08T10:00:00Z');
  const person = { participantId: 'p-1', userId: 'u-1', email: 'a@x.com', fullName: 'Ada' };

  function setup(counts: { sent: number; failed: number }, taken = { participantIds: ['p-1'], recipients: [person] }) {
    const reminderRepo = {
      findDueIds: jest.fn().mockResolvedValue([]),
      findSendingIds: jest.fn().mockResolvedValue(['rem-1']),
      findById: jest.fn().mockResolvedValue({ id: 'rem-1', programId: 'prog-1', subject: 's', body: 'b', audienceCount: 300 }),
      markFailed: jest.fn().mockResolvedValue(undefined),
      markSent: jest.fn(),
    };
    const sendRepo = {
      countResolved: jest.fn().mockResolvedValue(counts),
      takeQueued: jest.fn().mockResolvedValue(taken),
      markPublished: jest.fn().mockResolvedValue(undefined),
      cancelQueued: jest.fn().mockResolvedValue(undefined),
    };
    const emit = jest.fn().mockResolvedValue(undefined);
    const tx = { $queryRaw: jest.fn().mockResolvedValue([{ status: 'sending' }]) };
    const program = {
      name: 'P',
      brandId: 'b-1',
      contactEmail: null,
      fundingResultsAnnouncedAt: null,
      brand: { name: 'B', websiteUrl: 'https://b.example', landingUrl: null, primaryColor: '#123456', logoUrl: 'https://b.example/l.png', settings: null },
    };
    const service = new ParticipantReminderDispatchService(
      {
        program: { findUnique: jest.fn().mockResolvedValue(program) },
        $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
      } as unknown as PrismaService,
      reminderRepo as unknown as ParticipantReminderRepository,
      sendRepo as unknown as ParticipantReminderSendRepository,
      {} as unknown as ParticipantEmailAudienceService,
      { emit } as unknown as RabbitMQProducerService,
      { runExclusive: jest.fn() } as unknown as CronLockService,
    );
    return { service, reminderRepo, sendRepo, emit };
  }

  it('stops the email and cancels its queued rows when most resolved sends failed', async () => {
    const { service, reminderRepo, sendRepo, emit } = setup({ sent: 40, failed: 60 });

    await service.dispatchDue(NOW);

    expect(reminderRepo.markFailed).toHaveBeenCalledWith(
      'rem-1',
      'Most sends are failing, check email delivery and reschedule',
      expect.anything(),
    );
    expect(sendRepo.cancelQueued).toHaveBeenCalledWith('rem-1', expect.anything());
    expect(sendRepo.takeQueued).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('keeps dripping below the breaker, and carries the brand colour and logo', async () => {
    const { service, reminderRepo, emit } = setup({ sent: 51, failed: 49 });

    await service.dispatchDue(NOW);

    expect(reminderRepo.markFailed).not.toHaveBeenCalled();
    expect(emit.mock.calls[0][1].brand).toEqual({
      name: 'B',
      websiteUrl: 'https://b.example',
      primaryColor: '#123456',
      logoUrl: 'https://b.example/l.png',
    });
  });

  it('publishes only the active recipients but names the batch by everyone taken', async () => {
    const { service, sendRepo, emit } = setup(
      { sent: 0, failed: 0 },
      { participantIds: ['p-1', 'p-2'], recipients: [person] },
    );

    await service.dispatchDue(NOW);

    expect(emit.mock.calls[0][1].recipients).toEqual([person]);
    expect(emit.mock.calls[0][2].messageId).toMatch(/^participant-reminder:rem-1:/);
    expect(sendRepo.markPublished).toHaveBeenCalledWith('rem-1', ['p-1'], expect.anything());
  });

  it('publishes nothing when the whole batch was deactivated', async () => {
    const { service, emit, sendRepo } = setup({ sent: 0, failed: 0 }, { participantIds: ['p-2'], recipients: [] });

    await service.dispatchDue(NOW);

    expect(emit).not.toHaveBeenCalled();
    expect(sendRepo.markPublished).not.toHaveBeenCalled();
  });
});
