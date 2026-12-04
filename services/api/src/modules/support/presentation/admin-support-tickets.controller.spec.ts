// services/api/src/modules/support/presentation/admin-support-tickets.controller.spec.ts
//
// Reply, status change and delete only checked program assignment, so any
// assigned admin (a reviewer, a news writer) could answer or close tickets.
// They now also need support:write, checked before any ticket is read or written.
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { UserRole } from '@core/entities/user.entity';
import { AdminSupportTicketsController } from './admin-support-tickets.controller';

const PROGRAM_ID = 'prog-1';
const USER = { userId: 'user-1', adminId: 'admin-1', email: 'a@example.com', role: UserRole.ADMIN } as never;
const SUPER = { userId: 'user-2', adminId: 'admin-2', email: 's@example.com', role: UserRole.SUPER_ADMIN } as never;

const scopedAdmin = (permissions: string[]) => ({
  accessLevel: 1,
  canManageAdmins: false,
  canAssignRoles: false,
  customPermissions: [],
  role: { name: 'Scoped', permissions },
  adminBrands: [],
  adminPrograms: [{ programId: PROGRAM_ID, permissions: [] }],
});

function build(permissions: string[]) {
  const prisma = {
    admin: { findUnique: jest.fn().mockResolvedValue({ id: 'admin-1', fullName: 'A', adminPrograms: [{ id: 'ap-1' }] }) },
    participantApplication: { findMany: jest.fn().mockResolvedValue([]) },
    supportTicket: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
    $transaction: jest.fn(),
  };
  const prismaRead = { admin: { findUnique: jest.fn().mockResolvedValue(scopedAdmin(permissions)) }, program: { findUnique: jest.fn() } };
  const controller = new AdminSupportTicketsController(prisma as never, { publish: jest.fn() } as never, prismaRead as never);
  return { controller, prisma, prismaRead };
}

const writes = [
  { name: 'reply', call: (c: AdminSupportTicketsController, u: never) => c.reply(u, PROGRAM_ID, 't-1', { message: 'hi' } as never) },
  { name: 'update', call: (c: AdminSupportTicketsController, u: never) => c.update(u, PROGRAM_ID, 't-1', { status: 'closed' } as never) },
  { name: 'delete', call: (c: AdminSupportTicketsController, u: never) => c.delete(u, PROGRAM_ID, 't-1') },
];

describe('AdminSupportTicketsController write permissions', () => {
  it.each(writes)('$name: an assigned admin without support:write is refused before the ticket is touched', async ({ call }) => {
    const { controller, prisma } = build(['review:write', 'content:write']);
    await expect(call(controller, USER)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.supportTicket.findFirst).not.toHaveBeenCalled();
    expect(prisma.supportTicket.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each(writes)('$name: support:write gets through to the ticket lookup', async ({ call }) => {
    const { controller, prisma } = build(['support:write']);
    await expect(call(controller, USER)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.supportTicket.findFirst).toHaveBeenCalled();
  });

  it.each(writes)('$name: a super admin needs no permission lookup', async ({ call }) => {
    const { controller, prismaRead } = build([]);
    await expect(call(controller, SUPER)).rejects.toBeInstanceOf(NotFoundException);
    expect(prismaRead.admin.findUnique).not.toHaveBeenCalled();
  });
});

const UUID_A = '6f1c2a40-8d3b-4a5e-9b7c-1d2e3f4a5b6c';
const UUID_B = '0a9d8c7b-6e5f-4a3b-8c2d-1e0f9a8b7c6d';
const T0 = new Date('2026-12-01T10:00:00Z');
const T1 = new Date('2026-12-02T10:00:00Z');

// Fuller mock for the inbox routes: list, counts, assignees, detail, update, reply.
function buildInbox(permissions: string[] = ['support:write']) {
  const tx = { supportTicketMessage: { create: jest.fn() }, supportTicket: { update: jest.fn() } };
  const prisma = {
    admin: {
      findUnique: jest.fn().mockResolvedValue({ id: 'admin-1', fullName: 'Me Admin', adminPrograms: [{ id: 'ap-1' }] }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    participantApplication: { findMany: jest.fn().mockResolvedValue([{ participantId: 'part-1' }]) },
    participant: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
    supportTicket: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      groupBy: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    supportTicketMessage: { create: jest.fn() },
    $transaction: jest.fn(async (arg: unknown) => (typeof arg === 'function' ? arg(tx) : Promise.all(arg as Promise<unknown>[]))),
  };
  const prismaRead = { admin: { findUnique: jest.fn().mockResolvedValue(scopedAdmin(permissions)) }, program: { findUnique: jest.fn() } };
  const rabbit = { emit: jest.fn(), publish: jest.fn() };
  const controller = new AdminSupportTicketsController(prisma as never, rabbit as never, prismaRead as never);
  return { controller, prisma, prismaRead, rabbit, tx };
}

const ticketRow = (over: Record<string, unknown> = {}) => ({
  id: 't-1',
  ticketNumber: 'TKT-1',
  category: 'c',
  subCategory: null,
  subject: 's',
  status: 'open',
  priority: 'normal',
  participantId: 'part-1',
  assignedTo: null,
  pinnedAt: null,
  createdAt: T0,
  updatedAt: T0,
  messages: [],
  ...over,
});

describe('AdminSupportTicketsController list ordering', () => {
  it('pins first (nulls last), then last activity newest first, with stable tiebreakers', async () => {
    const { controller, prisma } = buildInbox();
    await controller.list(USER, PROGRAM_ID);
    expect(prisma.supportTicket.findMany.mock.calls[0][0].orderBy).toEqual([
      { pinnedAt: { sort: 'desc', nulls: 'last' } },
      { updatedAt: 'desc' },
      { createdAt: 'desc' },
      { id: 'desc' },
    ]);
  });

  it('sort=waiting flips updatedAt to ascending', async () => {
    const { controller, prisma } = buildInbox();
    await controller.list(USER, PROGRAM_ID, undefined, undefined, undefined, undefined, undefined, 'waiting');
    expect(prisma.supportTicket.findMany.mock.calls[0][0].orderBy[1]).toEqual({ updatedAt: 'asc' });
  });

  it('rejects an unknown sort', async () => {
    const { controller, prisma } = buildInbox();
    await expect(controller.list(USER, PROGRAM_ID, undefined, undefined, undefined, undefined, undefined, 'oldest')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.supportTicket.findMany).not.toHaveBeenCalled();
  });
});

describe('AdminSupportTicketsController list assignee filter', () => {
  const run = (assignee: string) => {
    const ctx = buildInbox();
    return { ...ctx, result: ctx.controller.list(USER, PROGRAM_ID, undefined, undefined, undefined, undefined, undefined, undefined, assignee) };
  };
  const whereOf = (prisma: ReturnType<typeof buildInbox>['prisma']) => prisma.supportTicket.findMany.mock.calls[0][0].where;

  it.each([
    ['me', { assignedTo: 'admin-1' }],
    ['unassigned', { assignedTo: null }],
    [UUID_A, { assignedTo: UUID_A }],
  ])('assignee=%s filters on assignedTo', async (assignee, expected) => {
    const { prisma, result } = run(assignee);
    await result;
    expect(whereOf(prisma)).toMatchObject({ deletedAt: null, ...expected });
  });

  it('keeps the program scope next to the assignee filter', async () => {
    const { prisma, result } = run('me');
    await result;
    expect(whereOf(prisma).AND).toEqual([{ OR: [{ programId: PROGRAM_ID }, { programId: null, participantId: { in: ['part-1'] } }] }]);
  });

  it('rejects a bad value before querying', async () => {
    const { prisma, result } = run('everyone');
    await expect(result).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.supportTicket.findMany).not.toHaveBeenCalled();
  });
});

describe('AdminSupportTicketsController list items', () => {
  const listOne = async (row: Record<string, unknown>, admins: unknown[] = []) => {
    const ctx = buildInbox();
    ctx.prisma.supportTicket.findMany.mockResolvedValue([ticketRow(row)]);
    ctx.prisma.admin.findMany.mockResolvedValue(admins);
    const res = await ctx.controller.list(USER, PROGRAM_ID);
    return { ...ctx, item: res.data[0] };
  };
  const msg = (isFromAdmin: boolean, text = 'hi') => ({ message: text, isFromAdmin, createdAt: T1 });

  it('only asks for the latest public, non-deleted message', async () => {
    const { prisma } = await listOne({});
    expect(prisma.supportTicket.findMany.mock.calls[0][0].include.messages).toMatchObject({
      where: { isInternalNote: false, deletedAt: null },
      take: 1,
      orderBy: { createdAt: 'desc' },
    });
  });

  it.each([
    ['open, last from participant', { status: 'open', messages: [msg(false)] }, true],
    ['open, last from admin', { status: 'open', messages: [msg(true)] }, false],
    ['resolved, last from participant', { status: 'resolved', messages: [msg(false)] }, false],
    ['open, no messages', { status: 'open', messages: [] }, true],
  ])('awaitingReply: %s', async (_name, row, expected) => {
    const { item } = await listOne(row);
    expect(item.awaitingReply).toBe(expected);
  });

  it('lastMessage is stripped text and drives lastMessageAt', async () => {
    const { item } = await listOne({ messages: [msg(false, '<p>Hello&nbsp;&amp; <b>bye</b></p>')] });
    expect(item.lastMessage).toEqual({ preview: 'Hello & bye', isFromAdmin: false, createdAt: T1 });
    expect(item.lastMessageAt).toBe(T1);
  });

  it('with no public message, lastMessage is null and lastMessageAt falls back to updatedAt', async () => {
    const { item } = await listOne({ messages: [] });
    expect(item.lastMessage).toBeNull();
    expect(item.lastMessageAt).toBe(T0);
  });

  it('resolves assignees with one admin query for the page, unknown ids get a null name', async () => {
    const ctx = buildInbox();
    ctx.prisma.supportTicket.findMany.mockResolvedValue([
      ticketRow({ id: 't-1', assignedTo: UUID_A }),
      ticketRow({ id: 't-2', assignedTo: UUID_A }),
      ticketRow({ id: 't-3', assignedTo: UUID_B }),
      ticketRow({ id: 't-4', assignedTo: null, pinnedAt: T1 }),
    ]);
    ctx.prisma.admin.findMany.mockResolvedValue([{ id: UUID_A, fullName: 'Ana' }]);
    const { data } = await ctx.controller.list(USER, PROGRAM_ID);

    expect(ctx.prisma.admin.findMany).toHaveBeenCalledTimes(1);
    expect(data.map((d) => d.assignee)).toEqual([{ id: UUID_A, name: 'Ana' }, { id: UUID_A, name: 'Ana' }, { id: UUID_B, name: null }, null]);
    expect(data.map((d) => d.isPinned)).toEqual([false, false, false, true]);
  });
});

describe('AdminSupportTicketsController counts', () => {
  it('runs one groupBy on status, zero-fills and sums all, with scope and filters but no status', async () => {
    const { controller, prisma } = buildInbox(['support:read']);
    prisma.supportTicket.groupBy.mockResolvedValue([
      { status: 'open', _count: { _all: 3 } },
      { status: 'resolved', _count: { _all: 2 } },
    ]);

    const res = await controller.counts(USER, PROGRAM_ID, 'refund', 'high', 'me');

    expect(res).toEqual({ all: 5, open: 3, in_progress: 0, waiting_response: 0, resolved: 2, closed: 0 });
    expect(prisma.supportTicket.groupBy).toHaveBeenCalledTimes(1);
    const arg = prisma.supportTicket.groupBy.mock.calls[0][0];
    expect(arg.by).toEqual(['status']);
    expect(arg.where).toMatchObject({ deletedAt: null, priority: 'high', assignedTo: 'admin-1' });
    expect(arg.where).not.toHaveProperty('status');
    expect(arg.where.AND[0]).toEqual({ OR: [{ programId: PROGRAM_ID }, { programId: null, participantId: { in: ['part-1'] } }] });
    expect(arg.where.AND).toHaveLength(2); // scope + search
  });

  it('rejects a bad assignee', async () => {
    const { controller, prisma } = buildInbox(['support:read']);
    await expect(controller.counts(USER, PROGRAM_ID, undefined, undefined, 'nope')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.supportTicket.groupBy).not.toHaveBeenCalled();
  });
});

describe('AdminSupportTicketsController inbox read routes need program access', () => {
  it('counts and assignees refuse an admin not assigned to the program before any query', async () => {
    const { controller, prisma } = buildInbox();
    prisma.admin.findUnique.mockResolvedValue({ id: 'admin-1', fullName: 'Me Admin', adminPrograms: [] });

    await expect(controller.counts(USER, PROGRAM_ID)).rejects.toThrow('You are not assigned to this program.');
    await expect(controller.assignees(USER, PROGRAM_ID)).rejects.toThrow('You are not assigned to this program.');

    expect(prisma.supportTicket.groupBy).not.toHaveBeenCalled();
    expect(prisma.admin.findMany).not.toHaveBeenCalled();
  });
});

describe('AdminSupportTicketsController assignees', () => {
  it('lists live, active admins of the program by name, plus the caller, names only', async () => {
    const { controller, prisma } = buildInbox(['support:read']);
    prisma.admin.findMany.mockResolvedValue([
      { id: UUID_B, fullName: 'Zed' },
      { id: UUID_A, fullName: 'Ana' },
    ]);

    const res = await controller.assignees(USER, PROGRAM_ID);

    expect(prisma.admin.findMany.mock.calls[0][0].where).toEqual({
      deletedAt: null,
      deactivatedAt: null,
      adminPrograms: { some: { programId: PROGRAM_ID, removedAt: null } },
    });
    expect(res).toEqual([
      { id: UUID_A, name: 'Ana' },
      { id: 'admin-1', name: 'Me Admin' },
      { id: UUID_B, name: 'Zed' },
    ]);
  });

  it('does not duplicate the caller when already assigned', async () => {
    const { controller, prisma } = buildInbox(['support:read']);
    prisma.admin.findMany.mockResolvedValue([{ id: 'admin-1', fullName: 'Me Admin' }]);
    expect(await controller.assignees(USER, PROGRAM_ID)).toEqual([{ id: 'admin-1', name: 'Me Admin' }]);
  });
});

describe('AdminSupportTicketsController update: pin and assignment', () => {
  const setup = (permissions?: string[]) => {
    const ctx = buildInbox(permissions);
    ctx.prisma.supportTicket.findFirst.mockResolvedValue({ id: 't-1', ticketNumber: 'TKT-1', subject: 's', status: 'open', participantId: 'part-1', pinnedAt: null, updatedAt: T0 });
    ctx.prisma.supportTicket.update.mockResolvedValue(ticketRow({ pinnedAt: T1 }));
    return ctx;
  };
  const dataOf = (prisma: ReturnType<typeof buildInbox>['prisma']) => prisma.supportTicket.update.mock.calls[0][0].data;

  it('pinned: true sets pinnedAt/pinnedBy and keeps updatedAt', async () => {
    const { controller, prisma } = setup();
    await controller.update(USER, PROGRAM_ID, 't-1', { pinned: true } as never);
    const data = dataOf(prisma);
    expect(data.pinnedAt).toBeInstanceOf(Date);
    expect(data.pinnedBy).toBe('admin-1');
    expect(data.updatedAt).toBe(T0);
  });

  it('pinned: true on an already pinned ticket keeps the original pin', async () => {
    const { controller, prisma } = setup();
    prisma.supportTicket.findFirst.mockResolvedValue({ id: 't-1', status: 'open', participantId: 'part-1', pinnedAt: T1, updatedAt: T0 });
    await controller.update(USER, PROGRAM_ID, 't-1', { pinned: true } as never);
    expect(dataOf(prisma)).not.toHaveProperty('pinnedAt');
    expect(dataOf(prisma)).not.toHaveProperty('pinnedBy');
  });

  it('pinned: false clears both and keeps updatedAt', async () => {
    const { controller, prisma } = setup();
    await controller.update(USER, PROGRAM_ID, 't-1', { pinned: false } as never);
    expect(dataOf(prisma)).toMatchObject({ pinnedAt: null, pinnedBy: null, updatedAt: T0 });
  });

  it('a status change still bumps updatedAt', async () => {
    const { controller, prisma } = setup();
    await controller.update(USER, PROGRAM_ID, 't-1', { pinned: true, status: 'in_progress' } as never);
    expect(dataOf(prisma)).not.toHaveProperty('updatedAt');
  });

  it('pin without support:write is forbidden before any read or write', async () => {
    const { controller, prisma } = setup(['review:write']);
    await expect(controller.update(USER, PROGRAM_ID, 't-1', { pinned: true } as never)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.supportTicket.findFirst).not.toHaveBeenCalled();
    expect(prisma.supportTicket.update).not.toHaveBeenCalled();
  });

  it('an empty body is still a 400', async () => {
    const { controller, prisma } = setup();
    await expect(controller.update(USER, PROGRAM_ID, 't-1', {} as never)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.supportTicket.update).not.toHaveBeenCalled();
  });

  it('assignedTo outside the assignable set is a 400 and writes nothing', async () => {
    const { controller, prisma } = setup();
    prisma.admin.findMany.mockResolvedValue([{ id: UUID_B, fullName: 'Zed' }]);
    await expect(controller.update(USER, PROGRAM_ID, 't-1', { assignedTo: UUID_A } as never)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.supportTicket.update).not.toHaveBeenCalled();
  });

  it('assignedTo an assignable admin, or the caller, is accepted without bumping updatedAt', async () => {
    const { controller, prisma } = setup();
    prisma.admin.findMany.mockResolvedValue([{ id: UUID_B, fullName: 'Zed' }]);
    await controller.update(USER, PROGRAM_ID, 't-1', { assignedTo: UUID_B } as never);
    expect(dataOf(prisma)).toMatchObject({ assignedTo: UUID_B, updatedAt: T0 });
    prisma.supportTicket.update.mockClear();
    await controller.update(USER, PROGRAM_ID, 't-1', { assignedTo: 'admin-1' } as never);
    expect(dataOf(prisma)).toMatchObject({ assignedTo: 'admin-1', updatedAt: T0 });
  });

  it('unassigning needs no membership check', async () => {
    const { controller, prisma } = setup();
    await controller.update(USER, PROGRAM_ID, 't-1', { assignedTo: null } as never);
    expect(prisma.admin.findMany).not.toHaveBeenCalled();
    expect(dataOf(prisma)).toMatchObject({ assignedTo: null, updatedAt: T0 });
  });
});

describe('AdminSupportTicketsController reply: internal notes', () => {
  const setup = () => {
    const ctx = buildInbox();
    ctx.prisma.supportTicket.findFirst.mockResolvedValue({ id: 't-1', ticketNumber: 'TKT-1', subject: 's', status: 'open', participantId: 'part-1', programId: PROGRAM_ID });
    return ctx;
  };

  it('an internal note creates the message and never touches the ticket or emits', async () => {
    const { controller, prisma, tx, rabbit } = setup();
    await controller.reply(USER, PROGRAM_ID, 't-1', { message: 'note', isInternalNote: true } as never);
    const created = [...prisma.supportTicketMessage.create.mock.calls, ...tx.supportTicketMessage.create.mock.calls];
    expect(created).toHaveLength(1);
    expect(created[0][0].data).toMatchObject({ isInternalNote: true, isFromAdmin: true });
    expect(tx.supportTicket.update).not.toHaveBeenCalled();
    expect(prisma.supportTicket.update).not.toHaveBeenCalled();
    expect(rabbit.emit).not.toHaveBeenCalled();
  });

  it('a normal reply still moves the ticket to waiting_response', async () => {
    const { controller, tx } = setup();
    await controller.reply(USER, PROGRAM_ID, 't-1', { message: 'hello' } as never);
    expect(tx.supportTicketMessage.create).toHaveBeenCalledTimes(1);
    expect(tx.supportTicket.update).toHaveBeenCalledWith({ where: { id: 't-1' }, data: { status: 'waiting_response' } });
  });
});

// Ticket list, counts, assignees and detail (with its messages and attachments)
// only checked programme assignment. They now also need the dashboard's
// "support-tickets" menu set, checked after the assignment check.
const ROLES: Record<string, string[]> = {
  newsWriter: ['program:read', 'content:read', 'content:write', 'announcements:read', 'announcements:write', 'media:read', 'media:write', 'documents:read'],
  reviewer: ['program:read', 'applications:read', 'applications:write', 'review:read', 'review:write', 'documents:read'],
  programAdmin: ['program:read', 'program:write', 'applications:read', 'applications:write', 'participants:read', 'participants:write', 'payments:read', 'documents:read', 'announcements:read', 'media:read'],
  finance: ['program:read', 'participants:read', 'payments:read', 'payments:write'],
  editor: ['program:read', 'content:read', 'content:write', 'documents:read', 'documents:write', 'media:read', 'media:write', 'announcements:read', 'announcements:write'],
  affiliateRecap: ['ambassadors:recap'],
  digitalMarketing: ['participants:read', 'participants:write', 'support:write', 'support:read', 'payments:read', 'announcements:read', 'media:write'],
  customerService: ['program:read', 'applications:read', 'participants:read', 'support:read', 'support:write', 'payments:read', 'support:impersonate'],
};

const reads = [
  { name: 'list', call: (c: AdminSupportTicketsController, u: never) => c.list(u, PROGRAM_ID) },
  { name: 'counts', call: (c: AdminSupportTicketsController, u: never) => c.counts(u, PROGRAM_ID) },
  { name: 'assignees', call: (c: AdminSupportTicketsController, u: never) => c.assignees(u, PROGRAM_ID) },
  { name: 'detail', call: (c: AdminSupportTicketsController, u: never) => c.getDetail(u, PROGRAM_ID, 't-1') },
];

describe('AdminSupportTicketsController read permissions', () => {
  describe.each(reads)('$name', ({ call }) => {
    it.each(['newsWriter', 'reviewer', 'programAdmin', 'finance', 'editor', 'affiliateRecap'])(
      '403 for %s before any ticket query',
      async (role) => {
        const { controller, prisma } = buildInbox(ROLES[role]);
        await expect(call(controller, USER)).rejects.toBeInstanceOf(ForbiddenException);
        expect(prisma.supportTicket.findMany).not.toHaveBeenCalled();
        expect(prisma.supportTicket.findFirst).not.toHaveBeenCalled();
        expect(prisma.supportTicket.groupBy).not.toHaveBeenCalled();
      },
    );

    it.each(['support:read', 'support:write'])('passes the permission check for an admin holding only %s', async (permission) => {
      const { controller } = buildInbox([permission]);
      // The detail route 404s on the empty mock; getting past the 403 is the point.
      await call(controller, USER).catch((err) => expect(err).toBeInstanceOf(NotFoundException));
    });

    it.each(['digitalMarketing', 'customerService'])('%s keeps the inbox', async (role) => {
      const { controller } = buildInbox(ROLES[role]);
      await call(controller, USER).catch((err) => expect(err).toBeInstanceOf(NotFoundException));
    });

    it('a platform-tier admin passes with no permission lookup', async () => {
      const { controller, prismaRead } = buildInbox([]);
      await call(controller, SUPER).catch((err) => expect(err).toBeInstanceOf(NotFoundException));
      expect(prismaRead.admin.findUnique).not.toHaveBeenCalled();
    });

    it('an unassigned admin still gets the scope error, not the permission one', async () => {
      const { controller, prisma } = buildInbox(ROLES.newsWriter);
      prisma.admin.findUnique.mockResolvedValue({ id: 'admin-1', fullName: 'A', adminPrograms: [] });
      const err = await call(controller, USER).catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err.message).toMatch(/not assigned/);
    });
  });
});
