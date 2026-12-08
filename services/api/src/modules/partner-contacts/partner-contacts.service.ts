// src/modules/partner-contacts/partner-contacts.service.ts
import { BadGatewayException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ChangeType } from '@prisma/client';
import { ListmonkClient, ListmonkError, ListmonkNotConfiguredError, ListmonkSubscriber } from '@modules/brand-email/listmonk.client';
import { CurrentUserData } from '@shared/decorators/current-user.decorator';
import { PrismaReadService } from '@shared/infrastructure/prisma/prisma-read.service';
import { resolveAuditActor } from '@shared/interceptors/audit-trail.interceptor';
import { CreateDataChangeLogDto, DataChangeLogService } from '@shared/services/data-change-log.service';
import { mapWithConcurrency } from '@shared/utils/map-with-concurrency';
import { ContactStatus, ContactType, RowOutcome, SkipReason, emailProblem, normalizeContactEmail } from './contact-email-check';
import {
    AddPartnerContactsDto,
    AddPartnerContactsResponse,
    AddRowResult,
    ListPartnerContactsQuery,
    ListPartnerContactsResponse,
    PartnerContactDto,
    PartnerContactFieldsDto,
    PartnerContactInput,
} from './partner-contacts.dto';

const PARTNER_LIST_TAG = 'ybb-partners';
const PARTNER_LIST_NAME = 'YBB partners & campuses';
const ADD_CONCURRENCY = 8;
const AUDIT_ENTITY = 'partner_contact';

interface PartnerAttribs {
    name?: string;
    institution?: string;
    type?: ContactType;
    country?: string;
    addedBy?: { id: string; name: string };
    addedAt?: string;
    source?: string;
}

const FIELDS = ['name', 'institution', 'type', 'country'] as const;
type PartnerField = (typeof FIELDS)[number];

const storedPartner = (sub: ListmonkSubscriber): PartnerAttribs => (sub.attribs?.partner ?? {}) as PartnerAttribs;

/** Provided fields only; a blank string counts as not provided (a blank spreadsheet cell, a cleared input). */
function provided(input: PartnerContactFieldsDto): Partial<Record<PartnerField, string>> {
    const out: Partial<Record<PartnerField, string>> = {};
    for (const f of FIELDS) {
        const v = typeof input[f] === 'string' ? input[f]!.trim() : undefined;
        if (v) out[f] = v;
    }
    return out;
}

/** Add path: stored wins, the input only fills fields that are missing or blank in storage. */
const fillMissing = (stored: PartnerAttribs, input: PartnerContactFieldsDto): PartnerAttribs => {
    const fill = Object.fromEntries(Object.entries(provided(input)).filter(([f]) => !stored[f as PartnerField]?.trim()));
    return { ...stored, ...fill };
};

@Injectable()
export class PartnerContactsService {
    private readonly logger = new Logger(PartnerContactsService.name);
    private listId?: Promise<number>;

    constructor(
        private readonly listmonk: ListmonkClient,
        private readonly prismaRead: PrismaReadService,
        private readonly auditLog: DataChangeLogService,
    ) {}

    async list(query: ListPartnerContactsQuery): Promise<ListPartnerContactsResponse> {
        return this.guarded(async () => {
            const listId = await this.partnerListId();
            const needle = query.search?.trim().toLowerCase();
            // ponytail: in-memory filter over the whole list, fine to ~5k contacts. Move to a Listmonk SQL query
            // (needs subscribers:sql_query) beyond that.
            const matches = (await this.listmonk.listSubscribers(listId))
                .map((sub) => ({ sub, dto: this.toDto(sub, listId) }))
                .filter(({ dto }) =>
                    (!needle || [dto.email, dto.name, dto.institution].some((v) => v?.toLowerCase().includes(needle))) &&
                    (!query.type || dto.type === query.type) &&
                    (!query.country || dto.country === query.country) &&
                    (!query.status || dto.status === query.status))
                .sort((a, b) => sortTime(b.sub) - sortTime(a.sub));
            const start = (query.page - 1) * query.pageSize;
            return {
                contacts: matches.slice(start, start + query.pageSize).map(({ dto }) => dto),
                total: matches.length,
                page: query.page,
                pageSize: query.pageSize,
            };
        });
    }

    async add(dto: AddPartnerContactsDto, actor: CurrentUserData): Promise<AddPartnerContactsResponse> {
        return this.guarded(async () => {
            const listId = await this.partnerListId();
            const addedBy = await this.actorRef(actor);
            const rows = this.screen(dto.contacts);
            const results = await mapWithConcurrency(rows, ADD_CONCURRENCY, async (row, index): Promise<AddRowResult> => {
                if (row.skip) return { email: row.email, outcome: 'skipped', reason: row.skip };
                try {
                    return { email: row.email, ...(await this.addOne(row.email, row.input, listId, addedBy)) };
                } catch (err) {
                    // Row index and status only: the address never reaches a log line.
                    this.logger.warn(`Partner contact row ${index} failed (${err instanceof ListmonkError ? (err.status ?? 'no status') : 'unexpected error'})`);
                    return { email: row.email, outcome: 'failed' };
                }
            });
            const counts = { added: 0, updated: 0, skipped: 0, failed: 0 } satisfies Record<RowOutcome, number>;
            results.forEach((r) => counts[r.outcome]++);
            await this.audit(actor, { action: ChangeType.bulk_update, afterState: { counts } });
            return { results, counts };
        });
    }

    async update(id: number, dto: PartnerContactFieldsDto, actor: CurrentUserData): Promise<PartnerContactDto> {
        return this.guarded(async () => {
            const listId = await this.partnerListId();
            const sub = await this.requirePartner(id, listId);
            const stored = storedPartner(sub);
            const next = provided(dto);
            const changedFields = FIELDS.filter((f) => next[f] !== undefined && next[f] !== stored[f]);
            const updated = await this.listmonk.updateSubscriber(sub, {
                name: sub.name?.trim() ? undefined : next.name, // Listmonk name only set when blank
                attribs: { partner: { ...stored, ...next } },
            });
            await this.audit(actor, { entityId: String(id), action: ChangeType.update, changedFields });
            return this.toDto(updated, listId);
        });
    }

    async remove(id: number, actor: CurrentUserData): Promise<{ id: number; status: 'unsubscribed' }> {
        return this.guarded(async () => {
            const listId = await this.partnerListId();
            await this.requirePartner(id, listId);
            await this.listmonk.unsubscribeFromList([id], listId);
            await this.audit(actor, { entityId: String(id), action: ChangeType.status_change });
            return { id, status: 'unsubscribed' };
        });
    }

    /** Normalise every row and decide the ones that never reach Listmonk, in upload order. */
    private screen(inputs: PartnerContactInput[]): { email: string; input: PartnerContactInput; skip?: SkipReason }[] {
        const seen = new Set<string>();
        return inputs.map((input) => {
            const email = normalizeContactEmail(input.email);
            const skip = emailProblem(email) ?? (seen.has(email) ? 'duplicate_in_upload' : undefined);
            seen.add(email);
            return { email, input, skip };
        });
    }

    /**
     * The blocked / unsubscribed-anywhere decision comes before any write: Listmonk's list "add" flips an
     * unsubscribed membership back to confirmed, so a skipped row must never reach it.
     */
    private async addOne(
        email: string,
        input: PartnerContactInput,
        listId: number,
        addedBy: { id: string; name: string },
    ): Promise<{ outcome: 'added' | 'updated' | 'skipped'; reason?: SkipReason }> {
        const found = await this.listmonk.findSubscriberByEmail(email);
        if (!found) {
            await this.listmonk.createSubscriber({
                email,
                name: provided(input).name ?? email.split('@')[0], // Listmonk rejects an empty name
                listIds: [listId],
                attribs: { partner: fillMissing({ addedBy, addedAt: new Date().toISOString(), source: 'dashboard' }, input) },
            });
            return { outcome: 'added' };
        }
        if (found.status === 'blocklisted') return { outcome: 'skipped', reason: 'blocked' };
        if (found.lists.some((l) => l.subscription_status === 'unsubscribed')) return { outcome: 'skipped', reason: 'previously_unsubscribed' };

        const wasOnList = found.lists.some((l) => l.id === listId);
        let sub = found;
        if (!wasOnList) {
            await this.listmonk.addSubscribersToList([found.id], listId);
            // The PUT resends every membership it is given, so re-read to include the one just added.
            const fresh = await this.listmonk.getSubscriber(found.id);
            if (!fresh) throw new ListmonkError('Listmonk request failed (404)', 404);
            sub = fresh;
        }
        const stored = storedPartner(sub);
        // No addedAt means the record was never completed (e.g. an earlier add whose PUT failed): stamp it now.
        const partner = fillMissing(stored.addedAt ? stored : { ...stored, addedBy, addedAt: new Date().toISOString(), source: 'dashboard' }, input);
        await this.listmonk.updateSubscriber(sub, {
            name: sub.name?.trim() ? undefined : provided(input).name,
            attribs: { partner },
        });
        return { outcome: wasOnList ? 'updated' : 'added' };
    }

    private async requirePartner(id: number, listId: number): Promise<ListmonkSubscriber> {
        const sub = await this.listmonk.getSubscriber(id);
        if (!sub || !sub.lists.some((l) => l.id === listId)) throw new NotFoundException('Contact not found');
        return sub;
    }

    private async actorRef(actor: CurrentUserData): Promise<{ id: string; name: string }> {
        const id = actor.adminId ?? actor.userId;
        const admin = actor.adminId
            ? await this.prismaRead.admin.findUnique({ where: { id: actor.adminId }, select: { fullName: true } })
            : null;
        return { id, name: admin?.fullName ?? '' };
    }

    private toDto(sub: ListmonkSubscriber, listId: number): PartnerContactDto {
        const partner = storedPartner(sub);
        const unsubscribed = sub.lists.find((l) => l.id === listId)?.subscription_status === 'unsubscribed';
        const status: ContactStatus = sub.status === 'blocklisted' ? 'blocked' : unsubscribed ? 'unsubscribed' : 'subscribed';
        return {
            id: sub.id,
            email: sub.email,
            name: partner.name ?? '', // never Listmonk's subscriber name: it may come from another list
            institution: partner.institution ?? null,
            type: partner.type ?? null,
            country: partner.country ?? null,
            status,
            addedBy: partner.addedBy ?? null,
            addedAt: partner.addedAt ?? null,
        };
    }

    private partnerListId(): Promise<number> {
        this.listId ??= this.listmonk.findOrCreateTaggedList(PARTNER_LIST_TAG, PARTNER_LIST_NAME).then(
            (list) => list.id,
            (err) => {
                this.listId = undefined; // a failed lookup must be retried, not memoised
                throw err;
            },
        );
        return this.listId;
    }

    /** Counts, ids and field names only: callers never pass an email, name or institution. */
    private audit(actor: CurrentUserData, entry: Omit<CreateDataChangeLogDto, 'entityType' | 'actorId' | 'actorType'>): Promise<void> {
        const { actorId, actorType } = resolveAuditActor(actor);
        return this.auditLog.log({ ...entry, entityType: AUDIT_ENTITY, actorType, actorId: actorId ?? undefined });
    }

    private async guarded<T>(fn: () => Promise<T>): Promise<T> {
        try {
            return await fn();
        } catch (err) {
            if (err instanceof ListmonkNotConfiguredError) throw new ServiceUnavailableException(err.message);
            if (err instanceof ListmonkError) throw new BadGatewayException(err.message);
            throw err;
        }
    }
}

const sortTime = (sub: ListmonkSubscriber): number => Date.parse(storedPartner(sub).addedAt ?? sub.created_at) || 0;
