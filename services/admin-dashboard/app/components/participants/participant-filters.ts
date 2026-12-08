// services/admin-dashboard/app/components/participants/participant-filters.ts
import { createSerializer, parseAsInteger, parseAsString, parseAsStringEnum, type inferParserType } from "nuqs";
import type { ApplicationFiltersInput } from "@/src/shared/api-client";

export const DEFAULT_PAGE_SIZE = 20;

const CATEGORY_VALUES = ["", "fully_funded", "self_funded"] as const;
// Payment status filter type includes "cancelled" even though it isn't one of
// the selectable options, matching the original state type.
const PAYMENT_STATUS_VALUES = ["", "unpaid", "paid", "processing", "failed", "cancelled", "refunded"] as const;
const FUNDING_DECISION_VALUES = ["", "awarded", "not_awarded", "none"] as const;
export const SORT_BY_VALUES = [
  "updatedAt",
  "createdAt",
  "submittedAt",
  "participantName",
  "country",
  "status",
  "registrationPaymentStatus",
  "programPaymentStatus",
] as const;
export const SORT_ORDER_VALUES = ["desc", "asc"] as const;

const str = () => parseAsString.withDefault("").withOptions({ clearOnDefault: true });
const oneOf = <T extends readonly string[]>(values: T) =>
  parseAsStringEnum([...values]).withDefault("" as T[number]).withOptions({ clearOnDefault: true });

// URL-persisted filter state (nuqs), shared by the participant list and the email composer.
export const participantsFilterParsers = {
  search: str(),
  status: str(),
  category: oneOf(CATEGORY_VALUES),
  country: str(),
  registrationPaymentStatus: oneOf(PAYMENT_STATUS_VALUES),
  programPaymentStatus: oneOf(PAYMENT_STATUS_VALUES),
  fundingDecision: oneOf(FUNDING_DECISION_VALUES),
  participationCategoryId: str(),
  sortBy: parseAsStringEnum([...SORT_BY_VALUES]).withDefault("updatedAt").withOptions({ clearOnDefault: true }),
  sortOrder: parseAsStringEnum([...SORT_ORDER_VALUES]).withDefault("desc").withOptions({ clearOnDefault: true }),
  startDate: str(),
  endDate: str(),
  page: parseAsInteger.withDefault(1).withOptions({ clearOnDefault: true }),
  pageSize: parseAsInteger.withDefault(DEFAULT_PAGE_SIZE).withOptions({ clearOnDefault: true }),
};

export type ParticipantFilterValues = inferParserType<typeof participantsFilterParsers>;

// The keys that select people; sort and paging are list-view concerns.
const FILTER_KEYS = [
  "search",
  "status",
  "category",
  "country",
  "registrationPaymentStatus",
  "programPaymentStatus",
  "fundingDecision",
  "participationCategoryId",
  "startDate",
  "endDate",
] as const;

export function toApplicationFilters(values: ParticipantFilterValues): ApplicationFiltersInput {
  return Object.fromEntries(FILTER_KEYS.filter((key) => values[key]).map((key) => [key, values[key]]));
}

const serialize = createSerializer(participantsFilterParsers);

/** "?status=draft&..." for the filters only (empty string when none), for links into the composer. */
export function toQueryString(values: ParticipantFilterValues): string {
  return serialize(toApplicationFilters(values) as Partial<ParticipantFilterValues>);
}
