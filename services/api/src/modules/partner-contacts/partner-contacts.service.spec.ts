// src/modules/partner-contacts/partner-contacts.service.spec.ts
import { BadGatewayException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ChangeType } from '@prisma/client';
import { ListmonkError, ListmonkNotConfiguredError, ListmonkSubscriber } from '@modules/brand-email/listmonk.client';
import { PartnerContactsService } from './partner-contacts.service';

const LIST = 7;
const OTHER_LIST = 3;
const ACTOR = { userId: 'u-1', email: 'admin@ybb.org', brandId: 'b-1', adminId: 'admin-1' };
const ADDED_BY = { id: 'admin-1', name: 'Ada Admin' };

const sub = (over: Partial<ListmonkSubscriber> = {}): ListmonkSubscriber => ({
    id: 11,
    email: 'dean@uni.edu',
    name: 'Dean',
    status: 'enabled',
    attribs: {},
    created_at: '2026-01-01T00:00:00Z',
    lists: [],
    ...over,
});
const member = (id: number, subscription_status: 'confirmed' | 'unsubscribed' = 'confirmed') => ({ id, subscription_status });

function build() {
    const listmonk = {
        findOrCreateTaggedList: jest.fn().mockResolvedValue({ id: LIST, created: false }),
        listSubscribers: jest.fn().mockResolvedValue([]),
        getSubscriber: jest.fn(),
        findSubscriberByEmail: jest.fn().mockResolvedValue(null),
        createSubscriber: jest.fn().mockResolvedValue(sub()),
        // Mirrors the real client: name and top-level attribs merged over the subscriber.
        updateSubscriber: jest.fn().mockImplementation(async (s: ListmonkSubscriber, c: { name?: string; attribs?: object }) => ({
            ...s,
            name: c.name ?? s.name,
            attribs: { ...s.attribs, ...c.attribs },
        })),
        addSubscribersToList: jest.fn().mockResolvedValue(undefined),
        unsubscribeFromList: jest.fn().mockResolvedValue(undefined),
    };
    const prismaRead = { admin: { findUnique: jest.fn().mockResolvedValue({ fullName: ADDED_BY.name }) } };
    const auditLog = { log: jest.fn().mockResolvedValue(undefined) };
    const service = new PartnerContactsService(listmonk as never, prismaRead as never, auditLog as never);
    return { service, listmonk, auditLog };
}

const add = (service: PartnerContactsService, ...contacts: { email: string; name?: string; institution?: string }[]) =>
    service.add({ contacts }, ACTOR);

describe('PartnerContactsService.add', () => {
    it('creates an unknown address on the partner list with namespaced attribs', async () => {
        const { service, listmonk } = build();
        const res = await add(service, { email: ' Dean@Uni.EDU ', name: 'Dean', institution: 'Uni' });
        expect(res.results).toEqual([{ email: 'dean@uni.edu', outcome: 'added' }]);
        const input = listmonk.createSubscriber.mock.calls[0][0];
        expect(input).toMatchObject({ email: 'dean@uni.edu', listIds: [LIST] });
        expect(input.attribs.partner).toMatchObject({ name: 'Dean', institution: 'Uni', addedBy: ADDED_BY, source: 'dashboard' });
    });

    it('create without a name never sends an empty Listmonk name (email local part) and stores no partner name', async () => {
        const { service, listmonk } = build();
        await add(service, { email: 'dean@uni.edu', name: '   ' });
        const input = listmonk.createSubscriber.mock.calls[0][0];
        expect(input.name).toBe('dean');
        expect(input.attribs.partner).not.toHaveProperty('name');
    });

    it('skips invalid and typo-domain rows without calling Listmonk', async () => {
        const { service, listmonk } = build();
        const res = await add(service, { email: 'nope' }, { email: 'x@gmial.com' });
        expect(res.results.map((r) => r.reason)).toEqual(['invalid_email', 'typo_domain']);
        expect(listmonk.findSubscriberByEmail).not.toHaveBeenCalled();
    });

    it('one added and one duplicate_in_upload for case/whitespace twins', async () => {
        const { service, listmonk } = build();
        const res = await add(service, { email: 'a@uni.edu' }, { email: '  A@UNI.edu ' });
        expect(res.results.map((r) => [r.outcome, r.reason])).toEqual([['added', undefined], ['skipped', 'duplicate_in_upload']]);
        expect(listmonk.createSubscriber).toHaveBeenCalledTimes(1);
        expect(res.counts).toEqual({ added: 1, updated: 0, skipped: 1, failed: 0 });
    });

    const expectNoWrites = (listmonk: ReturnType<typeof build>['listmonk']) => {
        for (const fn of [listmonk.createSubscriber, listmonk.addSubscribersToList, listmonk.getSubscriber, listmonk.updateSubscriber]) {
            expect(fn).not.toHaveBeenCalled();
        }
    };

    it.each([
        ['not on the partner list', [member(OTHER_LIST)]],
        ['on the partner list', [member(LIST)]],
    ])('never writes a blocklisted address (%s)', async (_label, lists) => {
        const { service, listmonk } = build();
        listmonk.findSubscriberByEmail.mockResolvedValue(sub({ status: 'blocklisted', lists }));
        const res = await add(service, { email: 'dean@uni.edu' });
        expect(res.results[0]).toEqual({ email: 'dean@uni.edu', outcome: 'skipped', reason: 'blocked' });
        expectNoWrites(listmonk);
    });

    it.each([
        ['unsubscribed from the partner list', [member(LIST, 'unsubscribed')]],
        ['unsubscribed from another list only (not on the partner list)', [member(OTHER_LIST, 'unsubscribed')]],
        ['on the partner list but unsubscribed from another', [member(LIST), member(OTHER_LIST, 'unsubscribed')]],
    ])('skips previously_unsubscribed: %s, and never writes', async (_label, lists) => {
        const { service, listmonk } = build();
        listmonk.findSubscriberByEmail.mockResolvedValue(sub({ lists }));
        const res = await add(service, { email: 'dean@uni.edu' });
        expect(res.results[0]).toEqual({ email: 'dean@uni.edu', outcome: 'skipped', reason: 'previously_unsubscribed' });
        expectNoWrites(listmonk);
    });

    it('updates an existing partner contact stored-wins: keeps stored values and addedBy, fills only missing fields', async () => {
        const { service, listmonk } = build();
        const stored = { institution: 'Old Uni', type: 'campus', addedBy: { id: 'a-0', name: 'First' }, addedAt: '2026-01-02T00:00:00Z' };
        listmonk.findSubscriberByEmail.mockResolvedValue(sub({ name: 'Old Name', lists: [member(LIST)], attribs: { city: 'Jakarta', partner: stored } }));
        const res = await add(service, { email: 'dean@uni.edu', name: 'New Name', institution: 'New Uni' });
        expect(res.results[0].outcome).toBe('updated');
        expect(listmonk.addSubscribersToList).not.toHaveBeenCalled();
        const [, changes] = listmonk.updateSubscriber.mock.calls[0];
        expect(changes.name).toBeUndefined(); // Listmonk name only set when blank
        expect(changes.attribs.partner).toEqual({ ...stored, name: 'New Name' }); // institution stays Old Uni; name was missing so filled
        expect(changes.attribs).not.toHaveProperty('city'); // other keys are merged by the client, not touched here
    });

    it('sets addedBy/addedAt/source on the add path when the stored record has no addedAt', async () => {
        const { service, listmonk } = build();
        listmonk.findSubscriberByEmail.mockResolvedValue(sub({ lists: [member(LIST)], attribs: { partner: { institution: 'Old Uni' } } }));
        await add(service, { email: 'dean@uni.edu' });
        expect(listmonk.updateSubscriber.mock.calls[0][1].attribs.partner).toMatchObject({ institution: 'Old Uni', addedBy: ADDED_BY, source: 'dashboard', addedAt: expect.any(String) });
    });

    it('adds an existing subscriber from another list: add, re-read, then PUT the fresh subscriber', async () => {
        const { service, listmonk } = build();
        const before = sub({ name: '', lists: [member(OTHER_LIST)] });
        const fresh = sub({ name: '', lists: [member(OTHER_LIST), member(LIST)] });
        listmonk.findSubscriberByEmail.mockResolvedValue(before);
        listmonk.getSubscriber.mockResolvedValue(fresh);
        const res = await add(service, { email: 'dean@uni.edu', name: 'Dean', institution: 'Uni' });
        expect(res.results[0].outcome).toBe('added');
        expect(listmonk.addSubscribersToList).toHaveBeenCalledWith([11], LIST);
        expect(listmonk.addSubscribersToList.mock.invocationCallOrder[0]).toBeLessThan(listmonk.getSubscriber.mock.invocationCallOrder[0]);
        const [passed, changes] = listmonk.updateSubscriber.mock.calls[0];
        expect(passed).toBe(fresh);
        expect(changes.name).toBe('Dean');
        expect(changes.attribs.partner).toMatchObject({ name: 'Dean', institution: 'Uni', addedBy: ADDED_BY, source: 'dashboard' });
    });

    it('turns a thrown row into failed while the rest succeed, without logging the address', async () => {
        const { service, listmonk } = build();
        const warn = jest.spyOn((service as never as { logger: { warn: () => void } }).logger, 'warn').mockImplementation();
        listmonk.findSubscriberByEmail.mockImplementation(async (email: string) => {
            if (email === 'bad@uni.edu') throw new ListmonkError('Listmonk request failed (500)', 500);
            return null;
        });
        const res = await add(service, { email: 'ok@uni.edu' }, { email: 'bad@uni.edu' }, { email: 'ok2@uni.edu' });
        expect(res.results.map((r) => r.outcome)).toEqual(['added', 'failed', 'added']);
        expect(res.results[1]).not.toHaveProperty('reason');
        expect(res.counts).toEqual({ added: 2, updated: 0, skipped: 0, failed: 1 });
        expect(JSON.stringify(warn.mock.calls)).not.toContain('@');
        expect(JSON.stringify(warn.mock.calls)).toContain('500');
    });

    it('audits counts only, with no email anywhere', async () => {
        const { service, auditLog } = build();
        await add(service, { email: 'dean@uni.edu', name: 'Dean', institution: 'Uni' });
        expect(auditLog.log).toHaveBeenCalledTimes(1);
        expect(auditLog.log.mock.calls[0][0]).toMatchObject({ entityType: 'partner_contact', action: ChangeType.bulk_update, afterState: { counts: { added: 1 } }, actorId: 'admin-1' });
        expect(JSON.stringify(auditLog.log.mock.calls)).not.toContain('@');
    });

    it('maps Listmonk errors to 503 / 502 and memoises the list id', async () => {
        const { service, listmonk } = build();
        listmonk.findOrCreateTaggedList.mockRejectedValueOnce(new ListmonkNotConfiguredError());
        await expect(add(service, { email: 'a@uni.edu' })).rejects.toBeInstanceOf(ServiceUnavailableException);
        await add(service, { email: 'a@uni.edu' });
        await add(service, { email: 'b@uni.edu' });
        expect(listmonk.findOrCreateTaggedList).toHaveBeenCalledTimes(2); // failure not memoised, success is
        listmonk.listSubscribers.mockRejectedValueOnce(new ListmonkError('Listmonk request failed (500)', 500));
        await expect(service.list({ page: 1, pageSize: 50 })).rejects.toBeInstanceOf(BadGatewayException);
    });
});

describe('PartnerContactsService.list', () => {
    const rows = [
        sub({ id: 1, email: 'a@uni.edu', name: 'Listmonk Alice', lists: [member(LIST)], created_at: '2026-01-01T00:00:00Z', attribs: { partner: { name: 'Alice', institution: 'Gadjah Mada', type: 'campus', country: 'ID', addedAt: '2026-03-01T00:00:00Z' } } }),
        sub({ id: 2, email: 'b@news.org', name: 'Bob', lists: [member(LIST, 'unsubscribed')], created_at: '2026-04-01T00:00:00Z', attribs: { partner: { name: 'Bob', type: 'media', country: 'MY' } } }),
        sub({ id: 3, email: 'c@x.org', name: 'Cy', status: 'blocklisted', lists: [member(LIST)], created_at: '2026-02-01T00:00:00Z', attribs: {} }),
    ];
    const run = async (query: object) => {
        const { service, listmonk } = build();
        listmonk.listSubscribers.mockResolvedValue(rows);
        return service.list({ page: 1, pageSize: 50, ...query });
    };

    it('maps status and sorts by addedAt (falling back to created_at) descending', async () => {
        const res = await run({});
        expect(res.contacts.map((c) => [c.id, c.status])).toEqual([[2, 'unsubscribed'], [1, 'subscribed'], [3, 'blocked']]);
        expect(res.contacts[1]).toMatchObject({ institution: 'Gadjah Mada', type: 'campus', country: 'ID', addedBy: null, addedAt: '2026-03-01T00:00:00Z' });
        expect(res.total).toBe(3);
    });

    it('shows the staff-entered partner name, never the Listmonk subscriber name', async () => {
        const { service, listmonk } = build();
        listmonk.listSubscribers.mockResolvedValue([sub({ name: 'Real Participant', lists: [member(LIST)] })]);
        expect((await service.list({ page: 1, pageSize: 50 })).contacts[0].name).toBe('');
        expect((await service.list({ page: 1, pageSize: 50, search: 'real participant' })).total).toBe(0);
    });

    it.each([
        [{ search: 'GADJAH' }, [1]],
        [{ search: 'bob' }, [2]],
        [{ search: 'news.org' }, [2]],
        [{ type: 'media' }, [2]],
        [{ country: 'ID' }, [1]],
        [{ status: 'blocked' }, [3]],
    ])('filters by %j', async (query, ids) => {
        expect((await run(query)).contacts.map((c) => c.id)).toEqual(ids);
    });

    it('pages after filtering and reports the full total', async () => {
        const res = await run({ page: 2, pageSize: 2 });
        expect(res).toMatchObject({ total: 3, page: 2, pageSize: 2 });
        expect(res.contacts.map((c) => c.id)).toEqual([3]);
    });
});

describe('PartnerContactsService.update / remove', () => {
    const onList = sub({ lists: [member(OTHER_LIST), member(LIST)], attribs: { city: 'Jakarta', partner: { institution: 'Uni', addedBy: ADDED_BY, addedAt: '2026-01-02T00:00:00Z' } } });

    it.each([
        ['missing', null],
        ['not on the partner list', sub({ lists: [member(OTHER_LIST)] })],
    ])('404s when the subscriber is %s', async (_label, found) => {
        const { service, listmonk } = build();
        listmonk.getSubscriber.mockResolvedValue(found);
        await expect(service.update(11, { name: 'X' }, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
        await expect(service.remove(11, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
        expect(listmonk.updateSubscriber).not.toHaveBeenCalled();
        expect(listmonk.unsubscribeFromList).not.toHaveBeenCalled();
    });

    it('edit is input-wins, passes the freshly read subscriber, keeps addedBy, audits only really changed fields', async () => {
        const { service, listmonk, auditLog } = build();
        listmonk.getSubscriber.mockResolvedValue(onList);
        const dto = await service.update(11, { name: '   ', institution: 'New Uni', type: 'partner', country: 'ID' }, ACTOR);
        const [passed, changes] = listmonk.updateSubscriber.mock.calls[0];
        expect(passed).toBe(onList);
        expect(changes.name).toBeUndefined(); // blank is not a change
        expect(changes.attribs.partner).toEqual({ institution: 'New Uni', type: 'partner', country: 'ID', addedBy: ADDED_BY, addedAt: '2026-01-02T00:00:00Z' });
        expect(dto).toMatchObject({ id: 11, institution: 'New Uni', status: 'subscribed' });
        expect(auditLog.log).toHaveBeenCalledWith(expect.objectContaining({ action: ChangeType.update, entityId: '11', changedFields: ['institution', 'type', 'country'] }));
        expect(JSON.stringify(auditLog.log.mock.calls)).not.toContain('@');
    });

    it('edit does not list an unchanged value as changed, and stores the name in partner.name', async () => {
        const { service, listmonk, auditLog } = build();
        listmonk.getSubscriber.mockResolvedValue(onList);
        const dto = await service.update(11, { name: ' Dr Dean ', institution: 'Uni' }, ACTOR);
        expect(listmonk.updateSubscriber.mock.calls[0][1].attribs.partner).toMatchObject({ name: 'Dr Dean', institution: 'Uni' });
        expect(dto.name).toBe('Dr Dean');
        expect(auditLog.log).toHaveBeenCalledWith(expect.objectContaining({ changedFields: ['name'] }));
    });

    it('remove unsubscribes from the partner list only', async () => {
        const { service, listmonk, auditLog } = build();
        listmonk.getSubscriber.mockResolvedValue(onList);
        await expect(service.remove(11, ACTOR)).resolves.toEqual({ id: 11, status: 'unsubscribed' });
        expect(listmonk.unsubscribeFromList).toHaveBeenCalledWith([11], LIST);
        expect(auditLog.log).toHaveBeenCalledWith(expect.objectContaining({ action: ChangeType.status_change, entityId: '11' }));
    });
});
