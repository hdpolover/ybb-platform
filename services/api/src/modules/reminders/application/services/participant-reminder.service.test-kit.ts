// src/modules/reminders/application/services/participant-reminder.service.test-kit.ts
// Shared fixtures for the participant-reminder service specs.
import { ParticipantReminderService } from './participant-reminder.service';
import { ParticipantReminderRepository } from '../../infrastructure/persistence/participant-reminder.repository';
import { ParticipantReminderSendRepository } from '../../infrastructure/persistence/participant-reminder-send.repository';
import { ParticipantEmailAudienceService } from './participant-email-audience.service';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';

export const FUTURE = '2099-01-01T08:00:00+07:00';
export const PAST = '2020-01-01T08:00:00+07:00';

export const row = (overrides: Record<string, unknown> = {}) => ({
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
  createdBy: 'user-1',
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  ...overrides,
});

export function build(program: Record<string, unknown> = {}) {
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
    admin: { findMany: jest.fn().mockResolvedValue([{ userId: 'user-1', fullName: 'Ada Admin' }]) },
  };
  const findByClientRequestId = jest.fn().mockResolvedValue(null);
  const findPageByReminder = jest.fn().mockResolvedValue({ rows: [], total: 0 });

  const service = new ParticipantReminderService(
    prisma as unknown as PrismaService,
    {
      create,
      findById,
      cancelIfNotSending,
      updateIfEditable,
      findByProgram,
      findByClientRequestId,
      // the real lookup, over the stubbed prisma.admin, so the one-query-per-page behaviour is what gets tested
      findAuthorNames: (ids: string[]) =>
        ParticipantReminderRepository.prototype.findAuthorNames.call({ prisma }, ids),
    } as unknown as ParticipantReminderRepository,
    {
      cancelQueued,
      findPageByReminder,
      summariseByReminderIds: jest.fn().mockResolvedValue([]),
    } as unknown as ParticipantReminderSendRepository,
    audience,
  );

  return { service, create, findById, cancelIfNotSending, cancelQueued, updateIfEditable, findByProgram, count, preview, prisma, findByClientRequestId, findPageByReminder };
}

export const base = { filters: {}, subject: 'S', body: '<p>B</p>' };
