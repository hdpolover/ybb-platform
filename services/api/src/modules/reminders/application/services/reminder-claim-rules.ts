// src/modules/reminders/application/services/reminder-claim-rules.ts
import {
  FAILURE_BREAKER_MIN_RESOLVED,
  FAILURE_BREAKER_RATIO,
  GROWTH_HOLD_MIN_INCREASE,
  MAX_EMAIL_RECIPIENTS,
} from '../../reminder.constants';

/**
 * Why a claimed email must not go out, or null when it may. `count` is people
 * (same unit as confirmedCount); a null confirmedCount is an older row with no
 * confirmation to compare against, so only the hard cap applies.
 */
export function evaluateClaimRules(count: number, confirmedCount: number | null): string | null {
  if (count > MAX_EMAIL_RECIPIENTS) {
    return `Audience of ${count} is over the ${MAX_EMAIL_RECIPIENTS} limit`;
  }
  if (
    confirmedCount !== null &&
    count > 2 * confirmedCount &&
    count - confirmedCount >= GROWTH_HOLD_MIN_INCREASE
  ) {
    return `Audience grew from ${confirmedCount} to ${count}, please re-confirm`;
  }
  return null;
}

/** True when enough sends have resolved and most of them failed: the provider is down, stop dripping. */
export function isDeliveryFailing(sent: number, failed: number): boolean {
  const resolved = sent + failed;
  return resolved >= FAILURE_BREAKER_MIN_RESOLVED && failed / resolved > FAILURE_BREAKER_RATIO;
}
