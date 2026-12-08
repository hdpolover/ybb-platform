// src/modules/reminders/application/services/reminder-audience.types.ts

/** One row in an email audience preview list. */
export interface ReminderAudienceMemberBase {
  applicationId: string;
  participantId: string;
  participantName: string;
  email: string;
  applicationStatus: string;
  registrationPaymentStatus: string;
  submittedAt: Date | null;
  registeredAt: Date;
}

export interface ReminderAudiencePreviewResult {
  /** True total; `members` is capped at `listLimit`. */
  count: number;
  members: ReminderAudienceMemberBase[];
  listLimit: number;
}
