// src/modules/brand-email/listmonk.client.ts
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DEFAULT_FROM_DOMAIN } from './brand-email-theme';

const REQUEST_TIMEOUT_MS = 10_000;
const DOMAIN_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

export class ListmonkError extends Error {
    constructor(message: string, readonly status?: number) {
        super(message);
        this.name = 'ListmonkError';
    }
}

export class ListmonkNotConfiguredError extends ListmonkError {
    constructor() {
        super('Listmonk is not configured (set LISTMONK_URL, LISTMONK_API_USER, LISTMONK_API_TOKEN)');
        this.name = 'ListmonkNotConfiguredError';
    }
}

interface ListmonkConfig {
    baseUrl: string;
    user: string;
    token: string;
}

export interface CreateDraftCampaignInput {
    name: string;
    subject: string;
    fromEmail: string;
    templateId: number;
    listIds: number[];
    body: string;
    replyTo?: string | null;
    tags?: string[];
}

export interface ListmonkSubscriber {
    id: number;
    email: string;
    name: string;
    status: 'enabled' | 'disabled' | 'blocklisted';
    attribs: Record<string, unknown>;
    created_at: string;
    lists: { id: number; subscription_status: 'unconfirmed' | 'confirmed' | 'unsubscribed' }[];
}

/** Emails travel in these paths and bodies, so errors for them never echo either. */
const SUBSCRIBER_PATH = '/api/subscribers';

/**
 * Thin native-fetch wrapper over the Listmonk v6 REST API. Config is optional:
 * with any of the three vars unset the app boots and callers see
 * `isConfigured() === false`.
 */
@Injectable()
export class ListmonkClient implements OnModuleInit {
    private readonly logger = new Logger(ListmonkClient.name);

    constructor(private readonly config: ConfigService) {}

    onModuleInit(): void {
        const vars = ['LISTMONK_URL', 'LISTMONK_API_USER', 'LISTMONK_API_TOKEN'].map((k) => this.env(k));
        const setCount = vars.filter(Boolean).length;
        if (setCount > 0 && setCount < 3) {
            this.logger.warn('Listmonk partially configured (need LISTMONK_URL, LISTMONK_API_USER and LISTMONK_API_TOKEN); email sync disabled');
        } else if (setCount === 3 && !this.resolveConfig()) {
            this.logger.warn('LISTMONK_URL is not a valid https/http URL; email sync disabled');
        }
        if (!DOMAIN_PATTERN.test(this.fromDomain())) {
            this.logger.warn('MARKETING_FROM_DOMAIN is not a valid domain; From addresses will be rejected by SES');
        }
    }

    isConfigured(): boolean {
        return this.resolveConfig() !== null;
    }

    fromDomain(): string {
        return this.env('MARKETING_FROM_DOMAIN') || DEFAULT_FROM_DOMAIN;
    }

    editUrl(campaignId: number): string {
        const cfg = this.requireConfig();
        return `${cfg.baseUrl}/admin/campaigns/${campaignId}`;
    }

    /** Find the campaign template named `name` and update it, else create it. */
    async upsertCampaignTemplate(name: string, body: string): Promise<{ id: number; created: boolean }> {
        const payload = { name, type: 'campaign', subject: '', body };
        const existing = await this.request<{ data: Array<{ id: number; name: string }> }>('GET', '/api/templates');
        const match = Array.isArray(existing.data) ? existing.data.find((t) => t.name === name) : undefined;
        if (match) {
            await this.request('PUT', `/api/templates/${match.id}`, payload);
            return { id: match.id, created: false };
        }
        const created = await this.request<{ data: { id: number } }>('POST', '/api/templates', payload);
        return { id: created.data.id, created: true };
    }

    /** Lists are matched by tag `ybb-program:<uuid>` (same convention as ybb-mailer). */
    findOrCreateProgramList(programId: string, listName: string): Promise<{ id: number; created: boolean }> {
        return this.findOrCreateTaggedList(`ybb-program:${programId}`, listName);
    }

    async findOrCreateTaggedList(tag: string, name: string): Promise<{ id: number; created: boolean }> {
        const found = await this.request<{ data: { results: Array<{ id: number; tags?: string[] }> } }>(
            'GET',
            `/api/lists?tag=${encodeURIComponent(tag)}&per_page=all&minimal=true`,
        );
        const match = found.data?.results?.find((l) => l.tags?.includes(tag));
        if (match) return { id: match.id, created: false };
        const created = await this.request<{ data: { id: number } }>('POST', '/api/lists', {
            name,
            type: 'private',
            optin: 'single',
            tags: [tag],
        });
        return { id: created.data.id, created: true };
    }

    async listSubscribers(listId: number): Promise<ListmonkSubscriber[]> {
        const res = await this.request<{ data: { results: ListmonkSubscriber[] } }>('GET', `${SUBSCRIBER_PATH}?list_id=${listId}&per_page=all`);
        return res.data?.results ?? [];
    }

    async getSubscriber(id: number): Promise<ListmonkSubscriber | null> {
        try {
            return (await this.request<{ data: ListmonkSubscriber }>('GET', `${SUBSCRIBER_PATH}/${id}`)).data;
        } catch (err) {
            // Listmonk answers 400 (not 404) for an unknown id.
            if (err instanceof ListmonkError && (err.status === 404 || err.status === 400)) return null;
            throw err;
        }
    }

    /**
     * Listmonk v6.2.0 `search` is an unanchored case-insensitive regex (`email ~* $3`), so the address is
     * escaped and anchored, then filtered to the exact match anyway.
     */
    async findSubscriberByEmail(email: string): Promise<ListmonkSubscriber | null> {
        const res = await this.request<{ data: { results: ListmonkSubscriber[] } }>(
            'GET',
            `${SUBSCRIBER_PATH}?search=${encodeURIComponent(`^${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)}&per_page=50`,
        );
        const wanted = email.toLowerCase();
        return res.data?.results?.find((s) => s.email.toLowerCase() === wanted) ?? null;
    }

    async createSubscriber(input: { email: string; name: string; listIds: number[]; attribs: Record<string, unknown> }): Promise<ListmonkSubscriber> {
        const res = await this.request<{ data: ListmonkSubscriber }>('POST', SUBSCRIBER_PATH, {
            email: input.email,
            name: input.name,
            status: 'enabled',
            lists: input.listIds,
            preconfirm_subscriptions: true,
            attribs: input.attribs,
        });
        return res.data;
    }

    /**
     * Listmonk v6.2.0 PUT /api/subscribers/:id (UpdateSubscriberWithLists, deleteLists=true) DELETES every
     * subscription not in `lists`, unsubscribed rows included, and an unsubscribed row that is listed keeps its
     * status. So we resend all current list ids: dropping the unsubscribed ones would erase the opt-out and
     * let a later add re-subscribe them. attribs is replaced wholesale, so top-level keys are merged here.
     * `status: ''` makes the query keep the current status (`CASE WHEN $4 != ''`, and the handler does not
     * validate it), so a blocklist landing between our read and this PUT is not reverted to enabled.
     */
    async updateSubscriber(
        sub: ListmonkSubscriber,
        changes: { name?: string; attribs?: Record<string, unknown> },
    ): Promise<ListmonkSubscriber> {
        const res = await this.request<{ data: ListmonkSubscriber }>('PUT', `${SUBSCRIBER_PATH}/${sub.id}`, {
            email: sub.email,
            name: changes.name ?? sub.name,
            status: '',
            lists: sub.lists.map((l) => l.id),
            attribs: { ...sub.attribs, ...changes.attribs },
        });
        return res.data;
    }

    async addSubscribersToList(ids: number[], listId: number): Promise<void> {
        await this.request('PUT', `${SUBSCRIBER_PATH}/lists`, { ids, action: 'add', target_list_ids: [listId], status: 'confirmed' });
    }

    async unsubscribeFromList(ids: number[], listId: number): Promise<void> {
        await this.request('PUT', `${SUBSCRIBER_PATH}/lists`, { ids, action: 'unsubscribe', target_list_ids: [listId] });
    }

    /** Creates a campaign; Listmonk creates it as `draft`. */
    async createDraftCampaign(input: CreateDraftCampaignInput): Promise<{ id: number }> {
        const payload: Record<string, unknown> = {
            name: input.name,
            subject: input.subject,
            lists: input.listIds,
            from_email: input.fromEmail,
            type: 'regular',
            content_type: 'richtext',
            messenger: 'email',
            template_id: input.templateId,
            body: input.body,
            tags: input.tags ?? [],
        };
        // Listmonk has no native reply-to field; it goes out as an SMTP header.
        if (input.replyTo) payload.headers = [{ 'Reply-To': input.replyTo }];
        const res = await this.request<{ data: { id: number } }>('POST', '/api/campaigns', payload);
        return { id: res.data.id };
    }

    private env(key: string): string {
        return (this.config.get<string>(key) ?? '').trim();
    }

    private resolveConfig(): ListmonkConfig | null {
        const url = this.env('LISTMONK_URL');
        const user = this.env('LISTMONK_API_USER');
        const token = this.env('LISTMONK_API_TOKEN');
        if (!url || !user || !token) return null;
        try {
            const parsed = new URL(url);
            if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
            return { baseUrl: parsed.origin + parsed.pathname.replace(/\/+$/, ''), user, token };
        } catch {
            return null;
        }
    }

    private requireConfig(): ListmonkConfig {
        const cfg = this.resolveConfig();
        if (!cfg) throw new ListmonkNotConfiguredError();
        return cfg;
    }

    private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
        const cfg = this.requireConfig();
        // Subscriber paths can carry an email (search query), so their errors name neither path nor body.
        const redact = path.startsWith(SUBSCRIBER_PATH);
        const label = redact ? 'Listmonk request' : `Listmonk ${method} ${path}`;
        let res: Response;
        try {
            res = await fetch(`${cfg.baseUrl}${path}`, {
                method,
                headers: {
                    Authorization: `token ${cfg.user}:${cfg.token}`,
                    Accept: 'application/json',
                    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                },
                body: body !== undefined ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
        } catch (err) {
            const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
            throw new ListmonkError(
                timedOut ? `${label} timed out after ${REQUEST_TIMEOUT_MS}ms` : `${label} failed: network error`,
            );
        }
        if (!res.ok) {
            if (redact) throw new ListmonkError(`${label} failed (${res.status})`, res.status);
            const detail = await res.text().catch(() => '');
            // Body is Listmonk's own error JSON; never echo request headers/token.
            throw new ListmonkError(`Listmonk ${method} ${path} returned ${res.status}: ${detail.slice(0, 300)}`, res.status);
        }
        return (await res.json()) as T;
    }
}
