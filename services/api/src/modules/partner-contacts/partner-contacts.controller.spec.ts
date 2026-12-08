// src/modules/partner-contacts/partner-contacts.controller.spec.ts
import { BadRequestException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { AddPartnerContactsDto, ListPartnerContactsQuery, PartnerContactFieldsDto } from './partner-contacts.dto';
import { PartnerContactsController } from './partner-contacts.controller';

const USER = { userId: 'u-1', email: 'admin@ybb.org', brandId: 'b-1', adminId: 'admin-1' };
const adminRow = (permissions: string[]) => ({
    accessLevel: 1,
    canManageAdmins: false,
    canAssignRoles: false,
    customPermissions: [],
    role: { name: 'Scoped', permissions },
    adminPrograms: [],
});

function build(permissions: string[]) {
    const service = { list: jest.fn().mockResolvedValue('list'), add: jest.fn().mockResolvedValue('add'), update: jest.fn().mockResolvedValue('update'), remove: jest.fn().mockResolvedValue('remove') };
    const prismaRead = { admin: { findUnique: jest.fn().mockResolvedValue(adminRow(permissions)) } };
    return { service, controller: new PartnerContactsController(service as never, prismaRead as never) };
}

const calls = (c: PartnerContactsController) => [
    () => c.list(USER, { page: 1, pageSize: 50 }),
    () => c.add(USER, { contacts: [{ email: 'a@uni.edu' }] }),
    () => c.update(USER, 1, { name: 'X' }),
    () => c.remove(USER, 1),
];

describe('PartnerContactsController', () => {
    it('403s every route without contacts:manage and never reaches the service', async () => {
        const { controller, service } = build(['participants:write']);
        for (const call of calls(controller)) await expect(call()).rejects.toBeInstanceOf(ForbiddenException);
        Object.values(service).forEach((fn) => expect(fn).not.toHaveBeenCalled());
    });

    it('lets contacts:manage through on every route', async () => {
        const { controller } = build(['contacts:manage']);
        await expect(Promise.all(calls(controller).map((call) => call()))).resolves.toEqual(['list', 'add', 'update', 'remove']);
    });
});

describe('partner-contacts DTO validation', () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } });
    const body = (metatype: new () => object, value: unknown) => pipe.transform(value, { type: 'body', metatype });
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ email: `p${i}@uni.edu` }));

    it('accepts 500 rows and rejects 501 and 0', async () => {
        await expect(body(AddPartnerContactsDto, { contacts: rows(500) })).resolves.toBeDefined();
        await expect(body(AddPartnerContactsDto, { contacts: rows(501) })).rejects.toBeInstanceOf(BadRequestException);
        await expect(body(AddPartnerContactsDto, { contacts: [] })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('does not 400 the batch on a malformed email, but does on a bad country or type', async () => {
        await expect(body(AddPartnerContactsDto, { contacts: [{ email: 'not an email' }] })).resolves.toBeDefined();
        await expect(body(AddPartnerContactsDto, { contacts: [{ email: 'a@uni.edu', country: 'id' }] })).rejects.toBeInstanceOf(BadRequestException);
        await expect(body(PartnerContactFieldsDto, { type: 'bogus' })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('coerces query paging and caps pageSize at 100', async () => {
        const q = (await pipe.transform({ page: '2', pageSize: '100' }, { type: 'query', metatype: ListPartnerContactsQuery })) as ListPartnerContactsQuery;
        expect([q.page, q.pageSize]).toEqual([2, 100]);
        await expect(pipe.transform({ pageSize: '101' }, { type: 'query', metatype: ListPartnerContactsQuery })).rejects.toBeInstanceOf(BadRequestException);
    });
});
