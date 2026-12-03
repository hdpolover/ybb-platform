// services/api/src/modules/support/presentation/dto/support-ticket.dto.spec.ts
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateSupportTicketDto, ReplySupportTicketDto, SUPPORT_MESSAGE_MAX_LENGTH } from './support-ticket.dto';

const failedFields = async (dto: object) => (await validate(dto)).map((error) => error.property);

describe('support ticket DTO length limits', () => {
  it('accepts a reply at the limit and refuses one character more, with a readable message', async () => {
    const atLimit = plainToInstance(ReplySupportTicketDto, { message: 'a'.repeat(SUPPORT_MESSAGE_MAX_LENGTH) });
    expect(await failedFields(atLimit)).toEqual([]);

    const over = plainToInstance(ReplySupportTicketDto, { message: 'a'.repeat(SUPPORT_MESSAGE_MAX_LENGTH + 1) });
    const errors = await validate(over);
    expect(errors.map((error) => error.property)).toEqual(['message']);
    expect(Object.values(errors[0].constraints ?? {})).toEqual([
      'Your message is too long. Please shorten it, or attach a file instead.',
    ]);
  });

  it('accepts the six attachments the portal allows and refuses an oversized list or URL', async () => {
    const file = { fileId: 'f-1', fileName: 'proof.png', fileUrl: 'https://cdn.ybbhub.com/prod/x/proof.png' };
    const six = plainToInstance(ReplySupportTicketDto, { message: 'hi', attachments: Array(6).fill(file) });
    expect(await failedFields(six)).toEqual([]);

    const eleven = plainToInstance(ReplySupportTicketDto, { message: 'hi', attachments: Array(11).fill(file) });
    expect(await failedFields(eleven)).toEqual(['attachments']);

    const longUrl = plainToInstance(ReplySupportTicketDto, {
      message: 'hi',
      attachments: [{ ...file, fileUrl: `https://cdn.ybbhub.com/${'a'.repeat(2048)}` }],
    });
    expect(await failedFields(longUrl)).toEqual(['attachments']);
  });

  it('bounds every text field of a new ticket to its column size', async () => {
    const valid = { category: 'payment', subject: 's'.repeat(255), description: 'd'.repeat(SUPPORT_MESSAGE_MAX_LENGTH) };
    expect(await failedFields(plainToInstance(CreateSupportTicketDto, valid))).toEqual([]);

    const tooLong = {
      category: 'c'.repeat(101),
      subCategory: 'c'.repeat(101),
      subject: 's'.repeat(256),
      description: 'd'.repeat(SUPPORT_MESSAGE_MAX_LENGTH + 1),
    };
    expect((await failedFields(plainToInstance(CreateSupportTicketDto, tooLong))).sort()).toEqual([
      'category',
      'description',
      'subCategory',
      'subject',
    ]);
  });
});
