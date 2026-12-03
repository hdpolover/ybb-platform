// services/api/src/modules/participants/application/utils/ambassador-share-link.util.ts
import { PrismaService } from '../../../../shared/infrastructure/prisma/prisma.service';
import { resolveAuthTargetProgram } from '../../../auth/application/services/auth-program-linking.util';
import { createAmbassadorShareToken } from './ambassador-share-token.util';

const DEFAULT_BRAND_HOST = 'ybb.co';

export type AmbassadorShareProgram = { slug: string; name: string };

/**
 * The edition a share link should point at: the brand's current registration
 * edition, i.e. the one a signed-out visitor is registered for by default
 * (same rule as auth, not a second copy of it). Null when the brand has no
 * open edition, so callers fall back to the ambassador's home programme.
 */
export async function resolveBrandShareProgram(
  prisma: PrismaService,
  brandId: string,
): Promise<AmbassadorShareProgram | null> {
  const program = await resolveAuthTargetProgram(prisma, { brandId, fallbackToLatestOpenProgram: true });
  return program ? { slug: program.slug, name: program.name } : null;
}

/** Throws when the share-token secret is missing (see createAmbassadorShareToken). */
export function buildAmbassadorShareLink(params: {
  ambassadorId: string;
  websiteUrl: string | null | undefined;
  programSlug: string;
}): string {
  const host = (params.websiteUrl || DEFAULT_BRAND_HOST).replace(/^https?:\/\//, '').replace(/\/$/, '');
  return `https://${host}/programs/${params.programSlug}?r=${createAmbassadorShareToken(params.ambassadorId)}`;
}
