// services/api/src/modules/support/presentation/support-ticket-inbox.helpers.spec.ts
import { BadRequestException } from '@nestjs/common';
import { SupportTicketStatus } from '@prisma/client';
import { buildMessagePreview, isAwaitingReply, parseAssigneeFilter, parseSort } from './support-ticket-inbox.helpers';

describe('buildMessagePreview', () => {
  it('strips tags, decodes the basic entities and collapses whitespace', () => {
    expect(buildMessagePreview('<p>Hello&nbsp;<b>world</b></p>\n<p>Tom &amp; Jerry &lt;3 &quot;hi&quot; it&#39;s</p>')).toBe(
      'Hello world Tom & Jerry <3 "hi" it\'s',
    );
  });

  it('cuts to 140 characters', () => {
    expect(buildMessagePreview('a'.repeat(300))).toHaveLength(140);
  });

  it('stays fast on a huge hostile body (only the head is converted)', () => {
    const startedAt = Date.now();
    buildMessagePreview('<'.repeat(100_000));
    buildMessagePreview(`\n${' '.repeat(100_000)}`);
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  it('returns an empty string for a tag-only message', () => {
    expect(buildMessagePreview('<p> </p>')).toBe('');
  });
});

describe('isAwaitingReply', () => {
  const { open, in_progress, waiting_response, resolved, closed } = SupportTicketStatus;

  it.each([
    [open, undefined, true],
    [open, { isFromAdmin: false }, true],
    [in_progress, { isFromAdmin: false }, true],
    [open, { isFromAdmin: true }, false],
    [waiting_response, { isFromAdmin: false }, false],
    [resolved, { isFromAdmin: false }, false],
    [closed, undefined, false],
  ])('status %s, last %j -> %s', (status, last, expected) => {
    expect(isAwaitingReply(status, last)).toBe(expected);
  });
});

describe('parseSort', () => {
  it('defaults to recent and accepts waiting', () => {
    expect(parseSort(undefined)).toBe('recent');
    expect(parseSort('')).toBe('recent');
    expect(parseSort('waiting')).toBe('waiting');
  });

  it('rejects anything else', () => {
    expect(() => parseSort('oldest')).toThrow(BadRequestException);
  });
});

describe('parseAssigneeFilter', () => {
  const UUID = '6f1c2a40-8d3b-4a5e-9b7c-1d2e3f4a5b6c';

  it('maps me, unassigned and a uuid to a where clause', () => {
    expect(parseAssigneeFilter(undefined, 'admin-1')).toBeUndefined();
    expect(parseAssigneeFilter('', 'admin-1')).toBeUndefined();
    expect(parseAssigneeFilter('me', 'admin-1')).toEqual({ assignedTo: 'admin-1' });
    expect(parseAssigneeFilter('unassigned', 'admin-1')).toEqual({ assignedTo: null });
    expect(parseAssigneeFilter(UUID, 'admin-1')).toEqual({ assignedTo: UUID });
  });

  it('rejects anything else', () => {
    expect(() => parseAssigneeFilter('everyone', 'admin-1')).toThrow(BadRequestException);
  });
});
