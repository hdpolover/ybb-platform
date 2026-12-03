// services/api/src/modules/support/application/commands/handlers/reply-support-ticket.handler.spec.ts
import { ReplySupportTicketHandler } from './reply-support-ticket.handler';
import { ReplySupportTicketCommand } from '../reply-support-ticket.command';

jest.mock('uuid', () => ({ v4: () => '00000000-0000-4000-8000-000000000000' }));
jest.mock('@shared/utils/resolve-active-program-contact', () => ({
    resolveActiveProgramContact: jest.fn().mockResolvedValue({ contactEmail: null }),
}));

/**
 * A participant reply must put the ticket back in front of support admins.
 * Closed tickets used to stay closed, so the reply never showed in the Open tab.
 */
describe('ReplySupportTicketHandler status reopen', () => {
    function build(status: string) {
        const ticketUpdate = jest.fn();
        const emit = jest.fn();
        const unitOfWork = {
            execute: jest.fn((fn: (repos: unknown) => Promise<void>) =>
                fn({ tx: { supportTicket: { update: ticketUpdate }, supportTicketMessage: { create: jest.fn() } } }),
            ),
        };
        const handler = new ReplySupportTicketHandler(
            {
                findById: jest.fn().mockResolvedValue({
                    id: 'ticket-1', ticketNumber: 'T-1', subject: 's', participantId: 'part-1', status,
                }),
            } as never,
            { findByUserId: jest.fn().mockResolvedValue({ id: 'part-1', userId: 'user-1', fullName: 'P' }) } as never,
            unitOfWork as never,
            { emit } as never,
            { user: { findUnique: jest.fn().mockResolvedValue({ email: 'p@example.com', brandId: null, brand: null }) } } as never,
        );
        return { handler, ticketUpdate, emit };
    }

    const run = (handler: ReplySupportTicketHandler) =>
        handler.execute(new ReplySupportTicketCommand('user-1', 'ticket-1', { message: 'hello', attachments: [] } as never));

    it('reopens a closed ticket and clears the closed and resolved fields', async () => {
        const { handler, ticketUpdate } = build('closed');
        await run(handler);
        expect(ticketUpdate).toHaveBeenCalledWith({
            where: { id: 'ticket-1' },
            data: {
                updatedAt: expect.any(Date),
                status: 'open',
                resolvedAt: null,
                resolvedBy: null,
                closedAt: null,
                closedBy: null,
                closedReason: null,
            },
        });
    });

    it.each(['waiting_response', 'resolved'])('still reopens a %s ticket', async (status) => {
        const { handler, ticketUpdate } = build(status);
        await run(handler);
        expect(ticketUpdate).toHaveBeenCalledTimes(1);
        expect(ticketUpdate.mock.calls[0][0].data.status).toBe('open');
    });

    it.each(['open', 'in_progress'])('only moves updatedAt on a %s ticket, so the reply sorts to the top', async (status) => {
        const { handler, ticketUpdate } = build(status);
        await run(handler);
        expect(ticketUpdate).toHaveBeenCalledTimes(1);
        expect(ticketUpdate).toHaveBeenCalledWith({
            where: { id: 'ticket-1' },
            data: { updatedAt: expect.any(Date) },
        });
    });

    it('emits support.ticket.replied with status open after reopening a closed ticket', async () => {
        const { handler, emit } = build('closed');
        await run(handler);
        expect(emit).toHaveBeenCalledWith('support.ticket.replied', expect.objectContaining({ status: 'open' }));
    });

    it('emits the unchanged status for an in_progress ticket', async () => {
        const { handler, emit } = build('in_progress');
        await run(handler);
        expect(emit).toHaveBeenCalledWith('support.ticket.replied', expect.objectContaining({ status: 'in_progress' }));
    });
});
