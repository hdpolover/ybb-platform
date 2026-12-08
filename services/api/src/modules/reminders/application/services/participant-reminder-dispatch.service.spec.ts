// src/modules/reminders/application/services/participant-reminder-dispatch.service.spec.ts
import { ParticipantReminderDispatchService } from './participant-reminder-dispatch.service';
import { ParticipantReminderRepository } from '../../infrastructure/persistence/participant-reminder.repository';
import { ParticipantReminderSendRepository } from '../../infrastructure/persistence/participant-reminder-send.repository';
import { ParticipantEmailAudienceService } from './participant-email-audience.service';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { RabbitMQProducerService } from '@shared/infrastructure/rabbitmq/rabbitmq-producer.service';
import { CronLockService } from '@shared/infrastructure/database/cron-lock.service';
import { buildBatchMessageId } from './participant-reminder-dispatch.service';
import { SUPPORT_EMAIL } from '../../../../common/constants';

type Status = 'scheduled' | 'sending' | 'sent' | 'failed' | 'cancelled';
type SendStatus = 'queued' | 'pending' | 'cancelled';

const people = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    participantId: `p-${i}`,
    userId: `u-${i}`,
    email: `p${i}@example.com`,
    fullName: `Person ${i}`,
  }));

const PROGRAM = {
  name: 'China Youth Summit 2026',
  brandId: 'brand-1',
  contactEmail: 'program@example.com' as string | null,
  fundingResultsAnnouncedAt: null as Date | null,
  brand: {
    name: 'China Youth Summit',
    websiteUrl: 'https://cys.example.com',
    landingUrl: 'https://cys.example.com',
    settings: { supportEmail: 'brand@example.com' } as { supportEmail: string | null } | null,
  },
};

interface Opts {
  audience?: number;
  confirmedCount?: number | null;
  filters?: object;
  program?: Partial<typeof PROGRAM>;
  brandSupport?: string | null;
  /** several sending emails at once (budget tests): queued rows per email */
}

/** In-memory stand-ins for the two repositories so a multi-tick run behaves like the real thing. */
function build(opts: Opts = {}) {
  const row = {
    id: 'rem-1',
    programId: 'prog-1',
    filters: opts.filters ?? {},
    subject: 'Hello {{participant_name}}',
    body: '<p>Hi</p>',
    status: 'scheduled' as Status,
    confirmedCount: opts.confirmedCount ?? null,
    audienceCount: null as number | null,
    failureReason: null as string | null,
  };
  const sends = new Map<string, { id: string; status: SendStatus; recipient: ReturnType<typeof people>[number] }>();

  const reminderRepo = {
    findDueIds: jest.fn(async () => (row.status === 'scheduled' ? [row.id] : [])),
    findSendingIds: jest.fn(async () => (row.status === 'sending' ? [row.id] : [])),
    findById: jest.fn(async () => row),
    claimForSending: jest.fn(async () => {
      if (row.status !== 'scheduled') return null;
      row.status = 'sending';
      row.audienceCount = null;
      return row;
    }),
    markFailed: jest.fn(async (_id: string, reason: string) => {
      if (row.status !== 'sending') return;
      row.status = 'failed';
      row.failureReason = reason;
    }),
    markSent: jest.fn(async (_id: string, count: number) => {
      if (row.status !== 'sending') return;
      row.status = 'sent';
      row.audienceCount = count;
    }),
  };
  const sendRepo = {
    // mirrors the real transaction: drop stale queued rows, insert, set audienceCount (or throw if no longer sending)
    queueAudience: jest.fn(async (_id: string, _p: string, rs: ReturnType<typeof people>) => {
      if (row.status !== 'sending') throw new Error('Email is no longer sending');
      sends.forEach((s, key) => s.status === 'queued' && sends.delete(key));
      rs.forEach((r) => sends.set(r.participantId, { id: r.participantId, status: 'queued', recipient: r }));
      row.audienceCount = rs.length;
    }),
    takeQueued: jest.fn(async (_id: string, limit: number) => {
      const recipients =
        row.status !== 'sending'
          ? []
          : [...sends.values()].filter((s) => s.status === 'queued').slice(0, limit).map((s) => s.recipient);
      return { recipients, participantIds: recipients.map((r) => r.participantId) };
    }),
    countResolved: jest.fn().mockResolvedValue({ sent: 0, failed: 0 }),
    markPublished: jest.fn(async (_id: string, ids: string[]) => {
      ids.forEach((id) => {
        const s = sends.get(id);
        if (s?.status === 'queued') s.status = 'pending';
      });
    }),
    countNonCancelled: jest.fn(async () => [...sends.values()].filter((s) => s.status !== 'cancelled').length),
    cancelQueued: jest.fn(async () => {
      sends.forEach((s) => s.status === 'queued' && (s.status = 'cancelled'));
    }),
  };
  const everyone = people(opts.audience ?? 0);
  const findRecipients = jest.fn(async () => everyone);
  const emit = jest.fn().mockResolvedValue(undefined);
  const program = {
    ...PROGRAM,
    ...opts.program,
    brand: {
      ...PROGRAM.brand,
      settings: opts.brandSupport === undefined ? PROGRAM.brand.settings : { supportEmail: opts.brandSupport },
    },
  };

  const programFindUnique = jest.fn().mockResolvedValue(program);
  const tx = { $queryRaw: jest.fn(async () => [{ status: row.status }]) };
  const prisma = {
    program: { findUnique: programFindUnique },
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };

  const service = new ParticipantReminderDispatchService(
    prisma as unknown as PrismaService,
    reminderRepo as unknown as ParticipantReminderRepository,
    sendRepo as unknown as ParticipantReminderSendRepository,
    { findRecipients } as unknown as ParticipantEmailAudienceService,
    { emit } as unknown as RabbitMQProducerService,
    { runExclusive: jest.fn((_n: string, fn: () => Promise<void>) => fn()) } as unknown as CronLockService,
  );

  return { service, row, sends, reminderRepo, sendRepo, findRecipients, emit, programFindUnique, tx };
}

const NOW = new Date('2026-12-10T00:00:00Z');

describe('ParticipantReminderDispatchService', () => {
  it('queues the whole audience at claim and drips 200, 200, 50, then marks sent', async () => {
    const { service, row, sends, emit } = build({ audience: 450 });

    await service.dispatchDue(NOW);
    expect(sends.size).toBe(450);
    expect(emit.mock.calls.map(([, payload]) => payload.recipients.length)).toEqual([200]);

    await service.dispatchDue(NOW);
    await service.dispatchDue(NOW);
    expect(emit.mock.calls.map(([, payload]) => payload.recipients.length)).toEqual([200, 200, 50]);
    expect(row.status).toBe('sending'); // the sent flip needs the tick that finds nothing queued

    await service.dispatchDue(NOW);
    expect(row.status).toBe('sent');
    expect(row.audienceCount).toBe(450);
    expect(emit).toHaveBeenCalledTimes(3);
  });

  it('republishes the identical batch when the publish succeeded but markPublished crashed', async () => {
    const { service, sendRepo, emit } = build({ audience: 250 });
    sendRepo.markPublished.mockRejectedValueOnce(new Error('db blip'));

    await service.dispatchDue(NOW);
    await service.dispatchDue(NOW);

    const [first, second] = emit.mock.calls.map(([, payload]) => payload.recipients);
    expect(first).toHaveLength(200);
    expect(second).toEqual(first);
    expect(emit.mock.calls[1][2].messageId).toBe(emit.mock.calls[0][2].messageId);
  });

  it('gives a republished batch the same messageId even when names, reply-to or brand text changed', async () => {
    const { service, sendRepo, emit, programFindUnique } = build({ audience: 5 });
    sendRepo.markPublished.mockRejectedValueOnce(new Error('db blip'));

    await service.dispatchDue(NOW);
    programFindUnique.mockResolvedValue({
      ...PROGRAM,
      name: 'Renamed Summit',
      contactEmail: 'other@example.com',
      brand: { ...PROGRAM.brand, settings: { supportEmail: 'new@example.com' } },
    });
    sendRepo.takeQueued.mockImplementationOnce(async () => ({
      recipients: people(5).map((p) => ({ ...p, fullName: 'Changed Name' })),
      participantIds: people(5).map((p) => p.participantId),
    }));
    await service.dispatchDue(NOW);

    expect(emit.mock.calls[1][1].replyTo).toBe('new@example.com');
    expect(emit.mock.calls[1][2].messageId).toBe(emit.mock.calls[0][2].messageId);
    expect(buildBatchMessageId('rem-1', ['a', 'b'])).not.toBe(buildBatchMessageId('rem-1', ['b', 'a']));
  });

  it('fails a sending email that has no rows and no audienceCount instead of marking it sent', async () => {
    const { service, row, emit } = build();
    row.status = 'sending';

    await service.dispatchDue(NOW);

    expect(row.status).toBe('failed');
    expect(row.failureReason).toBe('Could not prepare the recipients, please reschedule');
    expect(emit).not.toHaveBeenCalled();
  });

  it('after a failed claim, rescheduling with a different audience publishes only the new recipients', async () => {
    const { service, row, sends, sendRepo, findRecipients, emit } = build({ audience: 3 });
    sendRepo.queueAudience.mockImplementationOnce(async (_id, _p, rs) => {
      // the real call is one transaction, so a failing chunk leaves nothing behind
      expect(rs).toHaveLength(3);
      throw new Error('chunk 2 failed');
    });
    await service.dispatchDue(NOW);
    expect(row.status).toBe('failed');
    expect(sends.size).toBe(0);

    row.status = 'scheduled';
    findRecipients.mockResolvedValue(people(2).map((p) => ({ ...p, participantId: `new-${p.participantId}` })));
    await service.dispatchDue(NOW);

    expect(emit.mock.calls[0][1].recipients.map((r: { participantId: string }) => r.participantId)).toEqual([
      'new-p-0',
      'new-p-1',
    ]);
  });

  it('publishes nothing when the email is cancelled before the drip takes its lock', async () => {
    const { service, row, tx, emit, sendRepo } = build({ audience: 5 });
    await service.dispatchDue(NOW);
    emit.mockClear();
    row.status = 'cancelled';
    tx.$queryRaw.mockResolvedValue([{ status: 'cancelled' }]);

    await service.dispatchDue(NOW);

    expect(emit).not.toHaveBeenCalled();
    expect(sendRepo.markPublished).toHaveBeenCalledTimes(1); // only the first tick's
  });

  it('fails a sending email whose program is gone instead of throwing every tick', async () => {
    const { service, row, sends, programFindUnique } = build({ audience: 250 });
    await service.dispatchDue(NOW); // claim (program exists)
    programFindUnique.mockResolvedValue(null);

    await service.dispatchDue(NOW);

    expect(row.status).toBe('failed');
    expect(row.failureReason).toBe('Program not found');
    expect([...sends.values()].some((s) => s.status === 'queued')).toBe(false);
  });

  describe('global drip budget', () => {
    /** Two sending emails, oldest first; each take is a fixed DRIP_BATCH_SIZE so a retried take is identical. */
    function twoEmails(queuedPerEmail: Record<string, number>) {
      const queued = { ...queuedPerEmail };
      const finished: string[] = [];
      const emit = jest.fn().mockResolvedValue(undefined);
      const reminderRepo = {
        findDueIds: jest.fn().mockResolvedValue([]),
        findSendingIds: jest.fn(async () => Object.keys(queued).filter((id) => !finished.includes(id))),
        findById: jest.fn(async (id: string) => ({ id, programId: 'prog-1', subject: 's', body: 'b', audienceCount: 150 })),
        markSent: jest.fn(async (id: string) => void finished.push(id)),
      };
      const sendRepo = {
        takeQueued: jest.fn(async (id: string, limit: number) => {
          const recipients = people(Math.min(queued[id], limit)).map((p) => ({ ...p, participantId: `${id}-${p.participantId}` }));
          return { recipients, participantIds: recipients.map((r) => r.participantId) };
        }),
        countResolved: jest.fn().mockResolvedValue({ sent: 0, failed: 0 }),
        markPublished: jest.fn(async (id: string, ids: string[]) => void (queued[id] -= ids.length)),
        countNonCancelled: jest.fn().mockResolvedValue(150),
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
      return { service, emit, finished, sendRepo };
    }
    const sent = (emit: jest.Mock) => emit.mock.calls.map(([, p]) => [p.reminderId, p.recipients.length]);

    it('drips one full-size take per tick, oldest email first (FIFO)', async () => {
      const { service, emit, finished } = twoEmails({ old: 150, new: 150 });

      await service.dispatchDue(NOW);
      expect(sent(emit)).toEqual([['old', 150]]);

      emit.mockClear();
      await service.dispatchDue(NOW);
      expect(finished).toEqual(['old']);
      expect(sent(emit)).toEqual([['new', 150]]);
    });

    it('retries a take whose commit failed with the identical messageId, even after another email finished', async () => {
      const { service, emit, sendRepo } = twoEmails({ old: 150, new: 150 });
      sendRepo.markPublished.mockRejectedValueOnce(new Error('commit failed')); // old: emitted, rolled back

      await service.dispatchDue(NOW); // old's take fails after emit; the tick counts it as spent
      expect(sent(emit)).toEqual([['old', 150]]);

      await service.dispatchDue(NOW); // old is retried
      expect(emit.mock.calls[1][1].recipients).toEqual(emit.mock.calls[0][1].recipients);
      expect(emit.mock.calls[1][2].messageId).toBe(emit.mock.calls[0][2].messageId);
      expect(emit.mock.calls[0][2].timeout).toBe(10_000);
    });
  });

  it('leaves rows queued when the publish fails and retries next tick', async () => {
    const { service, sends, sendRepo, emit } = build({ audience: 10 });
    emit.mockRejectedValueOnce(new Error('broker down'));

    await service.dispatchDue(NOW);
    expect(sendRepo.markPublished).not.toHaveBeenCalled();
    expect([...sends.values()].every((s) => s.status === 'queued')).toBe(true);

    await service.dispatchDue(NOW);
    expect([...sends.values()].every((s) => s.status === 'pending')).toBe(true);
  });

  it('fails an audience over the cap and publishes nothing', async () => {
    const { service, row, sendRepo, emit } = build({ audience: 20001 });

    await service.dispatchDue(NOW);
    await service.dispatchDue(NOW);

    expect(row.status).toBe('failed');
    expect(row.failureReason).toBe('Audience of 20001 is over the 20000 limit');
    expect(sendRepo.queueAudience).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('holds the send when the audience more than doubled since confirmation, but not at 600', async () => {
    const ok = build({ audience: 600, confirmedCount: 300 });
    await ok.service.dispatchDue(NOW);
    expect(ok.sends.size).toBe(600);
    expect(ok.row.status).toBe('sending');

    const grown = build({ audience: 701, confirmedCount: 300 });
    await grown.service.dispatchDue(NOW);
    expect(grown.row.status).toBe('failed');
    expect(grown.row.failureReason).toBe('Audience grew from 300 to 701, please re-confirm');
    expect(grown.emit).not.toHaveBeenCalled();
  });

  it('fails an FF filter before the results are announced, without resolving the audience', async () => {
    const { service, row, findRecipients } = build({
      audience: 5,
      filters: { fundingDecision: 'awarded' },
      program: { fundingResultsAnnouncedAt: new Date('2026-12-20T00:00:00Z') },
    });

    await service.dispatchDue(NOW);

    expect(row.status).toBe('failed');
    expect(row.failureReason).toBe('FF results are not announced yet');
    expect(findRecipients).not.toHaveBeenCalled();
  });

  it('marks an empty audience sent with 0 and publishes nothing', async () => {
    const { service, row, emit } = build({ audience: 0 });

    await service.dispatchDue(NOW);

    expect(row.status).toBe('sent');
    expect(row.audienceCount).toBe(0);
    expect(emit).not.toHaveBeenCalled();
  });

  it('closes a claimed email as failed when queuing the rows throws', async () => {
    const { service, row, sendRepo } = build({ audience: 5 });
    sendRepo.queueAudience.mockRejectedValueOnce(new Error('db down'));

    await service.dispatchDue(NOW);

    expect(row.status).toBe('failed');
    expect(row.failureReason).toBe('Could not prepare the recipients, please reschedule');
  });

  it('does not publish the rest of a cancelled email and leaves released rows pending', async () => {
    const { service, row, sends, emit, sendRepo } = build({ audience: 450 });
    await service.dispatchDue(NOW);
    expect(emit).toHaveBeenCalledTimes(1);

    // what cancel does: status -> cancelled, queued rows -> cancelled, pending rows untouched
    row.status = 'cancelled';
    sends.forEach((s) => {
      if (s.status === 'queued') s.status = 'cancelled';
    });
    await service.dispatchDue(NOW);

    expect(emit).toHaveBeenCalledTimes(1);
    expect(sendRepo.markPublished).toHaveBeenCalledTimes(1);
    expect([...sends.values()].filter((s) => s.status === 'pending')).toHaveLength(200);
    expect([...sends.values()].filter((s) => s.status === 'cancelled')).toHaveLength(250);
  });


  it('applies no growth check when confirmedCount is null (older row)', async () => {
    const { service, row, sends } = build({ audience: 5000, confirmedCount: null });

    await service.dispatchDue(NOW);

    expect(row.status).toBe('sending');
    expect(sends.size).toBe(5000);
  });

  describe('payload', () => {
    const payloadOf = async (opts: Opts) => {
      const { service, emit } = build({ audience: 1, ...opts });
      await service.dispatchDue(NOW);
      return emit.mock.calls[0][1];
    };

    it('is SES-only html with the footer reason and payments link', async () => {
      const payload = await payloadOf({});
      expect(payload).toMatchObject({
        bodyFormat: 'html',
        allowFallback: false,
        footerReason: "You're receiving this because you registered for China Youth Summit 2026.",
        paymentsUrl: 'https://cys.example.com/dashboard/payments',
      });
      expect(payload.recipients).toHaveLength(1);
      expect(payload).not.toHaveProperty('audience');
    });

    it('replies to the brand support email first', async () => {
      expect((await payloadOf({})).replyTo).toBe('brand@example.com');
    });

    it('falls back to the program contact email, treating blank as absent', async () => {
      expect((await payloadOf({ brandSupport: '   ' })).replyTo).toBe('program@example.com');
    });

    it('falls back to SUPPORT_EMAIL when neither is set', async () => {
      const payload = await payloadOf({ brandSupport: null, program: { contactEmail: null } });
      expect(payload.replyTo).toBe(SUPPORT_EMAIL);
    });
  });
});
