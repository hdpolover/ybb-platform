// services/notification/src/modules/events/events.participant-reminder-keying.spec.ts
import { ConfigService } from '@nestjs/config';
import { RmqContext } from '@nestjs/microservices';
import { EventsController } from './events.controller';
import { NotificationIdempotencyService } from './notification-idempotency.service';
import { EmailService } from '../email/email.service';
import { ReceiptService } from '../email/receipt.service';
import { RabbitMQProducerService } from '../../shared/rabbitmq/rabbitmq-producer.service';

// In-memory stand-in for the Redis subset the idempotency service uses.
const fakeRedis = () => {
  const store = new Map<string, string>();
  return {
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string, _m: 'EX', _s: number, nx?: 'NX') => {
      if (nx && store.has(k)) return null;
      store.set(k, v);
      return 'OK' as const;
    },
    del: async (k: string) => (store.delete(k) ? 1 : 0),
    disconnect: () => undefined,
  };
};

// Each call is a distinct message (its own messageId), like two drip batches.
const contextFor = (messageId: string): RmqContext =>
  ({
    getMessage: () => ({
      content: Buffer.from('{}'),
      properties: { headers: {}, messageId },
    }),
    getChannelRef: () => ({ ack: jest.fn(), nack: jest.fn() }),
  }) as unknown as RmqContext;

describe('participant reminder send-once keyed on the reminder, not the batch', () => {
  const ada = { participantId: 'p-1', userId: 'u-1', email: 'ada@example.com', fullName: 'Ada' };
  const bob = { participantId: 'p-2', userId: 'u-2', email: 'bob@example.com', fullName: 'Bob' };
  const base = {
    reminderId: 'rem-1',
    programId: 'prog-1',
    programName: 'CYS 2026',
    subject: 'Hello',
    body: 'Hi there',
  };

  const build = () => {
    const idempotency = new NotificationIdempotencyService({
      get: () => undefined,
    } as unknown as ConfigService);
    idempotency.setRedisClientForTesting(fakeRedis());
    const send = jest.fn().mockResolvedValue({ data: { id: 'ses-1' } });
    const emit = jest.fn().mockResolvedValue(true);
    const controller = new EventsController(
      { sendParticipantReminderEmail: send } as unknown as EmailService,
      {} as ReceiptService,
      idempotency,
      { emit } as unknown as RabbitMQProducerService,
    );
    return { controller, send, emit };
  };

  it('mails a person once even when they arrive in two different batches, and reports sent both times', async () => {
    const { controller, send, emit } = build();

    await controller.handleParticipantReminderDispatch(
      { ...base, recipients: [ada] },
      contextFor('participant-reminder:rem-1:hash-a'),
    );
    await controller.handleParticipantReminderDispatch(
      { ...base, recipients: [ada, bob] },
      contextFor('participant-reminder:rem-1:hash-b'),
    );

    expect(send).toHaveBeenCalledTimes(2); // ada once, bob once
    const reported = emit.mock.calls.map(
      ([, body]) => body.results as { participantId: string; providerMessageId: string | null; error: string | null }[],
    );
    expect(reported[0]).toEqual([{ participantId: 'p-1', providerMessageId: 'ses-1', error: null }]);
    expect(reported[1]).toEqual([
      { participantId: 'p-1', providerMessageId: 'ses-1', error: null },
      { participantId: 'p-2', providerMessageId: 'ses-1', error: null },
    ]);
  });

  it('does not share the record between different reminders', async () => {
    const { controller, send } = build();

    await controller.handleParticipantReminderDispatch(
      { ...base, recipients: [ada] },
      contextFor('m-1'),
    );
    await controller.handleParticipantReminderDispatch(
      { ...base, reminderId: 'rem-2', recipients: [ada] },
      contextFor('m-2'),
    );

    expect(send).toHaveBeenCalledTimes(2);
  });

  it('an old-style payload without reminderId still sends, keyed on its message', async () => {
    const { controller, send } = build();
    const { reminderId: _omit, ...old } = base;

    await controller.handleParticipantReminderDispatch(
      { ...old, recipients: [ada] },
      contextFor('m-1'),
    );

    expect(send).toHaveBeenCalledTimes(1);
  });
});
