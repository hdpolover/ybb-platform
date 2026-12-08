// src/modules/reminders/application/services/participant-email-audience.service.spec.ts
import { BadRequestException } from '@nestjs/common';
import { ApplicationStatus } from '@core/entities/participant-application.entity';
import { PrismaReadService } from '@shared/infrastructure/prisma/prisma-read.service';
import { ACTIVE_PARTICIPANT_WHERE } from '@shared/utils/active-participant.filter';
import { ParticipantEmailAudienceService } from './participant-email-audience.service';
import { assertFundingFilterAllowed } from './funding-embargo';

function row(over: Record<string, unknown> = {}, email = 'ada@example.com', fullName = 'Ada Lovelace') {
  return {
    id: 'app-1',
    status: 'submitted',
    registrationPaymentStatus: 'paid',
    submittedAt: null,
    createdAt: new Date('2026-08-01T00:00:00.000Z'),
    personalData: {},
    participant: { id: 'p-1', fullName, user: { id: 'u-1', email } },
    ...over,
  };
}

describe('ParticipantEmailAudienceService', () => {
  let findMany: jest.Mock;
  let count: jest.Mock;
  let service: ParticipantEmailAudienceService;

  beforeEach(() => {
    findMany = jest.fn().mockResolvedValue([row()]);
    count = jest.fn().mockResolvedValue(1);
    service = new ParticipantEmailAudienceService({
      participantApplication: { findMany, count },
    } as unknown as PrismaReadService);
  });

  it('scopes to the program and active participants, then ANDs in the filters', async () => {
    await service.preview('prog-1', { status: ApplicationStatus.SUBMITTED, fundingDecision: 'none' });

    const expected = {
      programId: 'prog-1',
      deletedAt: null,
      participant: ACTIVE_PARTICIPANT_WHERE,
      status: 'submitted',
      fundingDecision: null,
    };
    expect(count).toHaveBeenCalledWith({ where: expected });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expected, take: 200 }));
  });

  it('preview returns the true count and the member list', async () => {
    count.mockResolvedValue(512);
    const result = await service.preview('prog-1', {}, 50);
    expect(result.count).toBe(512);
    expect(result.listLimit).toBe(50);
    expect(result.members[0]).toMatchObject({
      applicationId: 'app-1',
      participantId: 'p-1',
      participantName: 'Ada Lovelace',
      email: 'ada@example.com',
    });
  });

  it('findRecipients orders by createdAt, id and is not capped', async () => {
    await service.findRecipients('prog-1', {});
    const args = findMany.mock.calls[0][0];
    expect(args.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
    expect(args.take).toBeUndefined();
  });

  it('dedupes by trimmed lowercase email, keeping the earliest application', async () => {
    findMany.mockResolvedValue([
      row({ id: 'app-1' }, 'A@x.com', 'First'),
      row({ id: 'app-2', participant: { id: 'p-2', fullName: 'Second', user: { id: 'u-2', email: 'a@x.com ' } } }),
    ]);
    const recipients = await service.findRecipients('prog-1', {});
    expect(recipients).toEqual([{ participantId: 'p-1', userId: 'u-1', email: 'A@x.com', fullName: 'First' }]);
  });

  it('falls back to personal_data.full_name, then "Participant"', async () => {
    findMany.mockResolvedValue([
      row({ personalData: {} }, 'a@x.com', ''),
      row({ personalData: { full_name: 'Siti' }, participant: { id: 'p-2', fullName: '', user: { id: 'u-2', email: 'b@x.com' } } }),
    ]);
    const recipients = await service.findRecipients('prog-1', {});
    expect(recipients.map((r) => r.fullName)).toEqual(['Participant', 'Siti']);
  });
});

describe('assertFundingFilterAllowed', () => {
  const now = new Date('2026-12-08T00:00:00Z');

  it('throws when the filter is set and results are not announced, or announced in the future', () => {
    expect(() => assertFundingFilterAllowed({ fundingDecision: 'awarded' }, null, now)).toThrow(BadRequestException);
    expect(() =>
      assertFundingFilterAllowed({ fundingDecision: 'none' }, new Date('2026-12-09T00:00:00Z'), now),
    ).toThrow('FF results are not announced yet');
  });

  it('passes once announced, or when no fundingDecision filter is set', () => {
    expect(() => assertFundingFilterAllowed({ fundingDecision: 'awarded' }, new Date('2026-12-01T00:00:00Z'), now)).not.toThrow();
    expect(() => assertFundingFilterAllowed({}, null, now)).not.toThrow();
  });
});
