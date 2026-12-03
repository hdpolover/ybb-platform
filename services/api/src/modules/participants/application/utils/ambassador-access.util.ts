import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { PrismaReadService } from '@shared/infrastructure/prisma/prisma-read.service';
import { CurrentUserData } from '@shared/decorators/current-user.decorator';
import { resolveRevenueAccessScope, assertProgramAccess } from '@modules/stats/revenue/utils/revenue-access.util';
import { assertBrandPermission, assertProgramPermission, programIdsWithPermission } from '@shared/guards/admin-permission.guard';

// Write-level twin of the dashboard's "ambassadors" menu rule
// (services/admin-dashboard/lib/admin-access.ts programWritePermissions.ambassadors).
export const AMBASSADOR_WRITE_PERMISSIONS = ['participants:write', 'program:write'];

// Read-level twin, the dashboard's "ambassadors" menu rule verbatim
// (menuPermissionRules.ambassadors): every screen that calls the admin
// ambassador read routes is gated by that one rule. A superset of the write set.
export const AMBASSADOR_READ_PERMISSIONS = ['participants:read', ...AMBASSADOR_WRITE_PERMISSIONS];

// The monthly affiliate recap only: names, referral codes and counts, no
// ambassador email and no participant data. 'ambassadors:recap' alone opens this
// one route and nothing else (dashboard menu rule "ambassadors-recap").
export const AMBASSADOR_RECAP_PERMISSIONS = ['ambassadors:recap', ...AMBASSADOR_READ_PERMISSIONS];

/**
 * The programmes the admin HOLDS, the starting point of ambassador visibility.
 *
 * Returns null meaning "no restriction", which only a platform-scope admin
 * obtains. An empty array means the admin is scoped to nothing and must be shown
 * nothing - it must never be treated as "no filter", which is the trap that made
 * the users list return every brand when its parameter was simply omitted.
 *
 * Owner decision of 2026-12-03, for ambassadors ONLY (every other admin
 * resource stays strictly per programme): an ambassador belongs to its home
 * programme's BRAND, so an admin who holds a programme may see and act on the
 * ambassadors of that programme's brand, through that programme. The referral
 * code already works for every edition of the brand, and a yearly edition is a
 * separate programme row, so a per-programme rule hid last year's ambassadors
 * from this year's admins. This list is still what the admin explicitly holds;
 * resolveBrandIdsOfPrograms turns it into the brands it reaches, and a brand
 * with no held programme is never reachable.
 */
export async function resolveAmbassadorProgramScope(
  prismaRead: PrismaReadService,
  actor: CurrentUserData,
): Promise<string[] | null> {
  const scope = await resolveRevenueAccessScope(prismaRead, actor);

  if (scope.kind === 'platform') return null;

  // 'assigned': an explicit programme list. resolveRevenueAccessScope also fails
  // closed into this kind with an empty list when the caller has no admin row,
  // so an empty result here is a refusal, not an oversight.
  return scope.allowedProgramIds ?? [];
}

/**
 * resolveAmbassadorProgramScope narrowed to the held programmes on which the
 * caller holds a read permission, for the list route. null stays "no
 * restriction" (platform). Nothing left is a 403, not an empty list: the caller
 * may not see ambassadors at all, which is not the same as there being none.
 * The brand rule downstream is unchanged (the handler turns this list into
 * brands), so a brand is listed exactly when a held programme in it carries the
 * permission, which is also what assertBrandPermission counts.
 */
export async function resolveAmbassadorReadScope(
  prismaRead: PrismaReadService,
  actor: CurrentUserData,
): Promise<string[] | null> {
  const held = await resolveAmbassadorProgramScope(prismaRead, actor);
  if (held === null) return null;

  const readable = await programIdsWithPermission(prismaRead, actor, held, AMBASSADOR_READ_PERMISSIONS);
  if (readable.length === 0) {
    throw new ForbiddenException('You do not have permission to view ambassadors.');
  }
  return readable;
}

/**
 * The brand ids of these programmes. A programme that is missing or soft-deleted
 * contributes nothing, so an empty input, an unknown id or a lookup that finds
 * nothing all yield [] - which callers must treat as "no access", never as "no
 * filter". Shared by the list, the per-ambassador check and the recap so the
 * brand rule cannot drift between them.
 */
export async function resolveBrandIdsOfPrograms(
  prisma: PrismaService,
  programIds: readonly string[],
): Promise<string[]> {
  if (programIds.length === 0) return [];
  const programs = await prisma.program.findMany({
    where: { id: { in: [...programIds] }, deletedAt: null },
    select: { brandId: true },
  });
  return [...new Set(programs.map((program) => program.brandId).filter(Boolean))];
}

/**
 * Ambassadors whose home programme is a live programme of one of these brands.
 * `in: []` matches nothing, which is the fail-closed answer for no brands.
 */
export function homeProgramInBrands(brandIds: readonly string[]): Prisma.ProgramWhereInput {
  return { brandId: { in: [...brandIds] }, deletedAt: null };
}

/**
 * Refuse an action on an ambassador whose brand the caller holds no programme in.
 *
 * Resolves the ambassador's brand SERVER-SIDE from its own home programme. These
 * routes carry only the ambassador id, so there is no tenant id in the request
 * for a guard to check and nothing the caller supplies is trusted. A missing or
 * soft-deleted ambassador, or one whose programme or brand cannot be resolved,
 * is out of scope.
 *
 * Answers 404 rather than 403 for an out-of-scope ambassador. A 403 would
 * confirm the id exists, turning these routes into a cross-brand existence
 * oracle reachable by id enumeration - the same reason assertCanChangeUserStatus
 * scopes its lookup rather than reporting what it found.
 *
 * Write permission is checked with assertBrandPermission: the caller must hold
 * one of `requiredPermissions` through their role, custom permissions or a grant
 * on a programme they hold IN THIS BRAND. A grant on a programme of another
 * brand does not count. It fails with the same ForbiddenException that
 * assertProgramPermission raises.
 *
 * Returns the programme ids (null for platform) the route must keep referral
 * rows and the participants in them scoped to: the brand-wide visibility covers
 * the ambassador row only. With requiredPermissions that is the held programmes
 * carrying one of them, not every held programme, so a grant on one edition
 * never opens the participants of another.
 */
export async function assertAmbassadorAccess(
  prismaRead: PrismaReadService,
  actor: CurrentUserData,
  ambassadorId: string,
  requiredPermissions?: readonly string[],
): Promise<string[] | null> {
  const allowedProgramIds = await resolveAmbassadorProgramScope(prismaRead, actor);
  if (allowedProgramIds === null) return null;

  // Resolved BEFORE the ambassador lookup so "does not exist" and "exists in
  // another brand" run the same queries and cost the same.
  const heldBrandIds = await resolveBrandIdsOfPrograms(prismaRead, allowedProgramIds);

  const ambassador = await prismaRead.ambassador.findFirst({
    where: { id: ambassadorId, deletedAt: null },
    select: { program: { select: { brandId: true, deletedAt: true } } },
  });
  const brandId = ambassador?.program && !ambassador.program.deletedAt ? ambassador.program.brandId : null;
  if (!brandId || !heldBrandIds.includes(brandId)) {
    throw new NotFoundException('Ambassador not found');
  }
  // After the 404, so ids still cannot be probed across brands.
  if (requiredPermissions) {
    await assertBrandPermission(prismaRead, actor, brandId, requiredPermissions);
    return programIdsWithPermission(prismaRead, actor, allowedProgramIds, requiredPermissions);
  }
  return allowedProgramIds;
}

/**
 * Refuse creating an ambassador in a programme the caller does not hold.
 *
 * The programme id arrives in the BODY here, so a route-param guard cannot cover
 * it. assertProgramAccess is used rather than assertBrandAccess because the
 * latter is brand-grant-only and would reject every program-scoped admin.
 */
export async function assertAmbassadorCreateAccess(
  prismaRead: PrismaReadService,
  actor: CurrentUserData,
  programId: string,
): Promise<void> {
  const scope = await resolveRevenueAccessScope(prismaRead, actor);
  await assertProgramAccess(prismaRead, scope, programId);
  if (scope.kind !== 'platform') {
    await assertProgramPermission(prismaRead, actor, programId, AMBASSADOR_WRITE_PERMISSIONS);
  }
}
