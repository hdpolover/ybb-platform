// src/modules/reminders/application/services/participant-reminder-dispatch.fairness.spec.ts
import { ParticipantReminderDispatchService } from './participant-reminder-dispatch.service';
import { ParticipantReminderRepository } from '../../infrastructure/persistence/participant-reminder.repository';
import { ParticipantReminderSendRepository } from '../../infrastructure/persistence/participant-reminder-send.repository';
import { ParticipantEmailAudienceService } from './participant-email-audience.service';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { RabbitMQProducerService } from '@shared/infrastructure/rabbitmq/rabbitmq-producer.service';
import { CronLockService } from '@shared/infrastructure/database/cron-lock.service';

const NOW = new Date('2026-12-10T00:00:00Z');

const PROGRAM = { name: 'CYS', brandId: 'brand-1', contactEmail: null, fundingResultsAnnouncedAt: null, brand: null };

/** Sending emails oldest first (object key order), each with N queued rows left. */
function build(queuedPerEmail: Record<string, number>) {
  const queued = { ...queuedPerEmail };
  const finished: string[] = [];
  const emit = jest.fn().mockResolvedValue(undefined);
  const reminderRepo = {
    findDueIds: jest.fn().mockResolvedValue([]),
    findSendingIds: jest.fn(async () => Object.keys(queued).filter((id) => !finished.includes(id))),
    findById: jest.fn(async (id: string) => ({ id, programId: 'prog-1', subject: 's', body: 'b', audienceCount: 1 })),
    markSent: jest.fn(async (id: string) => void finished.push(id)),
  };
  const sendRepo = {
    takeQueued: jest.fn(async (id: string, limit: number) => {
      const recipients = Array.from({ length: Math.min(queued[id], limit) }, (_, i) => ({
        participantId: `${id}-${queued[id] - i}`,
        userId: 'u',
        email: 'x@example.com',
        fullName: 'X',
      }));
      return { recipients, participantIds: recipients.map((r) => r.participantId) };
    }),
    countResolved: jest.fn().mockResolvedValue({ sent: 0, failed: 0 }),
    markPublished: jest.fn(async (id: string, ids: string[]) => void (queued[id] -= ids.length)),
    countNonCancelled: jest.fn().mockResolvedValue(1),
  };
  const tx = { $queryRaw: jest.fn().mockResolvedValue([{ status: 'sending' }]) };
  const service = new ParticipantReminderDispatchService(
    {
      program: { findUnique: jest.fn().mockResolvedValue(PROGRAM) },
      $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaService,
    reminderRepo as unknown as ParticipantReminderRepository,
    sendRepo as unknown as ParticipantReminderSendRepository,
    {} as unknown as ParticipantEmailAudienceService,
    { emit } as unknown as RabbitMQProducerService,
    { runExclusive: jest.fn() } as unknown as CronLockService,
  );
  return { service, emit, finished, queued, sendRepo };
}

const sent = (emit: jest.Mock) => emit.mock.calls.map(([, p]) => [p.reminderId, p.recipients.length]);

describe('ParticipantReminderDispatchService fair drip budget', () => {
  it('lets a 20-recipient email finish in its first tick behind an already-sending 20,000 one', async () => {
    const { service, emit, queued, finished } = build({ big: 20_000, small: 20 });

    await service.dispatchDue(NOW);

    expect(sent(emit)).toEqual([['small', 20], ['big', 180]]); // small is served first; big keeps the rest
    expect(queued.small).toBe(0);
    expect(queued.big).toBe(19_820);

    await service.dispatchDue(NOW); // nothing queued for small: flips to sent
    expect(finished).toEqual(['small']);
    expect(sent(emit).slice(2)).toEqual([['big', 200]]);
  });

  it('splits the tick evenly between two big emails', async () => {
    const { service, emit } = build({ old: 1000, new: 1000 });

    await service.dispatchDue(NOW);

    expect(sent(emit)).toEqual([['new', 100], ['old', 100]]);
  });

  it('keeps even a small email served when many big ones are sending', async () => {
    const { service, emit } = build({ a: 5000, b: 5000, c: 5000, d: 5000, e: 5000, small: 5 });

    await service.dispatchDue(NOW);

    expect(sent(emit)[0]).toEqual(['small', 5]);
    expect(sent(emit).reduce((n, [, c]) => n + (c as number), 0)).toBe(200);
  });

  it('retries a take whose commit failed with the identical messageId', async () => {
    const { service, emit, sendRepo } = build({ old: 150, new: 150 });
    sendRepo.markPublished.mockRejectedValueOnce(new Error('commit failed')); // new: emitted, rolled back

    await service.dispatchDue(NOW);
    expect(sent(emit)).toEqual([['new', 100], ['old', 100]]); // the failed take still counts against the tick

    await service.dispatchDue(NOW);
    expect(emit.mock.calls[2][1].recipients).toEqual(emit.mock.calls[0][1].recipients);
    expect(emit.mock.calls[2][2].messageId).toBe(emit.mock.calls[0][2].messageId);
    expect(emit.mock.calls[0][2].timeout).toBe(10_000); // publish timeout kept
  });
});
