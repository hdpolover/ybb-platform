// src/modules/partner-contacts/contact-email-check.ts
import { isEmail } from 'class-validator';

export const CONTACT_TYPES = ['campus', 'partner', 'media', 'other'] as const;
export type ContactType = (typeof CONTACT_TYPES)[number];

export const CONTACT_STATUSES = ['subscribed', 'unsubscribed', 'blocked'] as const;
export type ContactStatus = (typeof CONTACT_STATUSES)[number];

export type SkipReason = 'invalid_email' | 'typo_domain' | 'duplicate_in_upload' | 'previously_unsubscribed' | 'blocked';
export type RowOutcome = 'added' | 'updated' | 'skipped' | 'failed';

// ponytail: constant list of common misspellings; upgrade to a validation service if bounces show misses.
const TYPO_DOMAINS: ReadonlySet<string> = new Set([
    'gmial.com', 'gmai.com', 'gmail.co', 'gamil.com', 'gnail.com',
    'yaho.com', 'yahoo.co', 'hotmial.com', 'hotmai.com', 'outlok.com',
]);

/** Same rule as @NormalizeEmail: trim and lowercase. */
export const normalizeContactEmail = (raw: string): string => raw.trim().toLowerCase();

/** Skip reason for a normalised address, or null when it may be added. */
export function emailProblem(email: string): 'invalid_email' | 'typo_domain' | null {
    if (!isEmail(email)) return 'invalid_email';
    return TYPO_DOMAINS.has(email.slice(email.lastIndexOf('@') + 1)) ? 'typo_domain' : null;
}
