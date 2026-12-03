// services/api/src/modules/support/presentation/support-ticket-inbox.helpers.ts
import { BadRequestException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { Prisma, SupportTicketStatus } from '@prisma/client';
import { richTextToPlainText } from '@shared/utils/rich-text';

export const MESSAGE_PREVIEW_LENGTH = 140;
// The tag and whitespace regexes in richTextToPlainText are quadratic on hostile input (seconds on a
// 100 KB body), and this runs for every row of the list: only convert the head of the message.
const PREVIEW_SOURCE_LENGTH = 2000;

export type TicketSort = 'recent' | 'waiting';

export function buildMessagePreview(html: string): string {
  return richTextToPlainText(html.slice(0, PREVIEW_SOURCE_LENGTH)).replace(/\s+/g, ' ').trim().slice(0, MESSAGE_PREVIEW_LENGTH);
}

// `lastPublicMessage` is the latest message that is not an internal note.
export function isAwaitingReply(status: SupportTicketStatus, lastPublicMessage?: { isFromAdmin: boolean }): boolean {
  const isOpen = status === SupportTicketStatus.open || status === SupportTicketStatus.in_progress;
  return isOpen && (!lastPublicMessage || !lastPublicMessage.isFromAdmin);
}

export function parseSort(value?: string): TicketSort {
  if (!value || value === 'recent') return 'recent';
  if (value === 'waiting') return 'waiting';
  throw new BadRequestException("sort must be 'recent' or 'waiting'.");
}

export function parseAssigneeFilter(value: string | undefined, adminId: string): Prisma.SupportTicketWhereInput | undefined {
  if (!value) return undefined;
  if (value === 'me') return { assignedTo: adminId };
  if (value === 'unassigned') return { assignedTo: null };
  if (isUUID(value)) return { assignedTo: value.toLowerCase() };
  throw new BadRequestException("assignee must be 'me', 'unassigned' or an admin id.");
}
