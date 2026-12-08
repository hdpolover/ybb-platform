// src/modules/reminders/application/dto/participant-reminder.dto.spec.ts
import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';
import { CreateParticipantReminderDto, PreviewParticipantEmailDto, UpdateParticipantReminderDto } from './participant-reminder.dto';

// The app's global pipe options; a nested DTO field without a decorator 400s every request.
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const meta = (metatype: ArgumentMetadata['metatype']): ArgumentMetadata => ({ type: 'body', metatype });
const create = (body: unknown) => pipe.transform(body, meta(CreateParticipantReminderDto));

const valid = { filters: { status: 'submitted', country: 'Indonesia', fundingDecision: 'none' }, subject: 'S', body: '<p>x</p>' };

describe('participant email DTOs through the global ValidationPipe', () => {
  it('accepts every filter field, send flags and an empty filter object', async () => {
    await expect(create(valid)).resolves.toBeDefined();
    await expect(create({ ...valid, filters: {} })).resolves.toBeDefined();
    await expect(
      create({ ...valid, filters: { ...valid.filters, startDate: '2026-01-01', participationCategoryId: '0b9e6a3c-3f0e-4c58-9a0c-1d9c3f3b2a11' }, sendNow: true, expectedCount: 4, acknowledgedLargeAudience: true }),
    ).resolves.toBeDefined();
  });

  it.each([
    ['unknown filter key', { filters: { nope: 1 } }],
    ['scoreStatus (not exposed)', { filters: { scoreStatus: 'pending' } }],
    ['bad status', { filters: { status: 'bogus' } }],
    ['bad date', { filters: { startDate: '2026-13-45' } }],
    ['missing filters', { filters: undefined }],
    ['negative expectedCount', { expectedCount: -1 }],
    ['scheduledAt without offset', { scheduledAt: '2099-01-01T08:00:00' }],
  ])('rejects %s', async (_name, patch) => {
    await expect(create({ ...valid, ...patch })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('create takes an optional UUID clientRequestId; update rejects it', async () => {
    await expect(create({ ...valid, clientRequestId: '11111111-1111-4111-8111-111111111111' })).resolves.toBeDefined();
    await expect(create({ ...valid, clientRequestId: 'not-a-uuid' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      pipe.transform({ clientRequestId: '11111111-1111-4111-8111-111111111111' }, meta(UpdateParticipantReminderDto)),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('update accepts a partial body and rejects a bad nested filter', async () => {
    await expect(pipe.transform({ subject: 'x' }, meta(UpdateParticipantReminderDto))).resolves.toBeDefined();
    await expect(pipe.transform({ filters: { status: 'bogus' } }, meta(UpdateParticipantReminderDto))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('the preview DTO takes only subject, body and filters (send flags are rejected, not ignored)', async () => {
    const preview = (body: unknown) => pipe.transform(body, meta(PreviewParticipantEmailDto));
    await expect(preview(valid)).resolves.toBeDefined();
    await expect(preview({ ...valid, sendNow: true })).rejects.toBeInstanceOf(BadRequestException);
    await expect(preview({ ...valid, expectedCount: 3 })).rejects.toBeInstanceOf(BadRequestException);
    await expect(preview({ ...valid, subject: undefined })).rejects.toBeInstanceOf(BadRequestException);
  });
});
