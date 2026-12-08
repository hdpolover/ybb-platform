// services/api/src/modules/brands/presentation/dto/brand-url.ts
import { TransformFnParams } from 'class-transformer';

// Brand URLs feed every email link and footer; a bare domain ("youthacademicforum.com")
// rendered as a relative, broken href, so a missing scheme is filled in before validation.
export const BRAND_URL_OPTIONS = { protocols: ['https', 'http'], require_protocol: true };

export function withHttpsScheme({ value }: TransformFnParams): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}
