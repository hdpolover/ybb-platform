// src/modules/reminders/application/services/participant-reminder-dispatch.service.spec.ts
import { ParticipantReminderDispatchService } from './participant-reminder-dispatch.service';
import { ParticipantReminderRepository } from '../../infrastructure/persistence/participant-reminder.repository';
import { ParticipantReminderSendRepository } from '../../infrastructure/persistence/participant-reminder-send.repository';
import { ParticipantEmailAudienceService } from './participant-email-audience.service';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { RabbitMQProducerService } from '@shared/infrastructure/rabbitmq/rabbitmq-producer.service';
import { CronLockService } from '@shared/infrastructure/database/cron-lock.service';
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
    insertQueued: jest.fn(async (_id: string, _p: string, rs: ReturnType<typeof people>) => {
      rs.forEach((r) => sends.set(r.participantId, { id: r.participantId, status: 'queued', recipient: r }));
    }),
    takeQueued: jest.fn(async (_id: string, limit: number) =>
      row.status !== 'sending'
        ? []
        : [...sends.values()].filter((s) => s.status === 'queued').slice(0, limit).map((s) => s.recipient),
    ),
    markPublished: jest.fn(async (_id: string, ids: string[]) => {
      ids.forEach((id) => {
        const s = sends.get(id);
        if (s?.status === 'queued') s.status = 'pending';
      });
    }),
    countNonCancelled: jest.fn(async () => [...sends.values()].filter((s) => s.status !== 'cancelled').length),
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

  const service = new ParticipantReminderDispatchService(
    { program: { findUnique: jest.fn().mockResolvedValue(program) } } as unknown as PrismaService,
    reminderRepo as unknown as ParticipantReminderRepository,
    sendRepo as unknown as ParticipantReminderSendRepository,
    { findRecipients } as unknown as ParticipantEmailAudienceService,
    { emit } as unknown as RabbitMQProducerService,
    { runExclusive: jest.fn((_n: string, fn: () => Promise<void>) => fn()) } as unknown as CronLockService,
  );

  return { service, row, sends, reminderRepo, sendRepo, findRecipients, emit };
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
    expect(sendRepo.insertQueued).not.toHaveBeenCalled();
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
    sendRepo.insertQueued.mockRejectedValueOnce(new Error('db down'));

    await service.dispatchDue(NOW);

    expect(row.status).toBe('failed');
    expect(row.failureReason).toMatch(/reschedule/);
  });

  it('does not publish the rest of a cancelled email and leaves released rows pending', async () => {
    const { service, row, sends, emit } = build({ audience: 450 });
    await service.dispatchDue(NOW);
    expect(emit).toHaveBeenCalledTimes(1);

    // what cancel does: status -> cancelled, queued rows -> cancelled, pending rows untouched
    row.status = 'cancelled';
    sends.forEach((s) => {
      if (s.status === 'queued') s.status = 'cancelled';
    });
    await service.dispatchDue(NOW);

    expect(emit).toHaveBeenCalledTimes(1);
    expect([...sends.values()].filter((s) => s.status === 'pending')).toHaveLength(200);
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
