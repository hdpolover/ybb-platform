// src/modules/reminders/application/services/reminder-preview.ts
import { buildParticipantPaymentsUrl } from '@modules/payments/application/utils/participant-dashboard-url.util';
import { getMaskableHosts } from '@shared/utils/masked-file-url';
import { renderReminderSubjectTokens, renderReminderTokens } from '@shared/utils/reminder-message-tokens.util';
import { sanitizeEmailHtml } from './email-html.sanitizer';

/** Same sanitiser on save and on preview, so the admin sees what will be stored. */
export const sanitizeReminderBody = (body: string): string => sanitizeEmailHtml(body, [...getMaskableHosts()]);

/**
 * The subject/body as one participant will read them: sanitised, tokens
 * substituted (values HTML-escaped in the body), payments link built the same
 * way dispatch builds it.
 */
export function renderReminderPreview(
  subject: string,
  body: string,
  participantName: string,
  program: { name: string; brand: Parameters<typeof buildParticipantPaymentsUrl>[0] },
): { subject: string; body: string } {
  const values = {
    participantName,
    programName: program.name,
    paymentsUrl: buildParticipantPaymentsUrl(program.brand),
  };
  return {
    subject: renderReminderSubjectTokens(subject, values),
    body: renderReminderTokens(sanitizeReminderBody(body), values),
  };
}
