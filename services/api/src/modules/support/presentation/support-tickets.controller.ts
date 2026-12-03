import { Controller, Get, Post, Param, Body, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { JwtAuthGuard } from '@modules/auth/infrastructure/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData } from '@shared/decorators/current-user.decorator';
import { CreateSupportTicketDto, ReplySupportTicketDto, SupportTicketResponseDto } from './dto/support-ticket.dto';
import { AuditTrail } from '@shared/decorators/audit-trail.decorator';
import { ChangeType } from '@prisma/client';
import { CreateSupportTicketCommand } from '../application/commands/create-support-ticket.command';
import { ReplySupportTicketCommand } from '../application/commands/reply-support-ticket.command';
import { ListSupportTicketsQuery } from '../application/queries/list-support-tickets.query';
import { GetSupportTicketQuery } from '../application/queries/get-support-ticket.query';

// Per participant, per route. The busiest real participant sent 3 replies in a minute and opened
// 3 tickets in an hour (production, 2026-12-03); each reply also bumps the ticket in the admin list.
const CREATE_TICKET_THROTTLE = { default: { limit: 5, ttl: 60_000 } };
const REPLY_TICKET_THROTTLE = { default: { limit: 10, ttl: 60_000 } };

@ApiTags('Support')
@Controller('support/tickets')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class SupportTicketsController {
    constructor(
        private readonly commandBus: CommandBus,
        private readonly queryBus: QueryBus,
    ) { }

    @Post()
    @Throttle(CREATE_TICKET_THROTTLE)
    @AuditTrail({ entityType: 'SupportTicket', action: ChangeType.create })
    @ApiOperation({ summary: 'Create a new support ticket' })
    @ApiResponse({ status: 201, description: 'Ticket created successfully' })
    async createTicket(
        @CurrentUser() user: CurrentUserData,
        @Body() dto: CreateSupportTicketDto,
    ): Promise<{ id: string }> {
        const id = await this.commandBus.execute(
            new CreateSupportTicketCommand(user.userId, dto),
        );
        return { id };
    }

    @Get()
    @ApiOperation({ summary: 'List my support tickets' })
    @ApiResponse({ status: 200, description: 'Return list of tickets', type: [SupportTicketResponseDto] })
    async listTickets(@CurrentUser() user: CurrentUserData): Promise<SupportTicketResponseDto[]> {
        return this.queryBus.execute(new ListSupportTicketsQuery(user.userId));
    }

    @Get(':id')
    @ApiOperation({ summary: 'Get ticket detail' })
    @ApiResponse({ status: 200, description: 'Return ticket detail', type: SupportTicketResponseDto })
    async getTicket(
        @CurrentUser() user: CurrentUserData,
        @Param('id') id: string,
    ): Promise<SupportTicketResponseDto> {
        return this.queryBus.execute(new GetSupportTicketQuery(id, user.userId));
    }

    @Post(':id/messages')
    @Throttle(REPLY_TICKET_THROTTLE)
    @AuditTrail({ entityType: 'SupportTicketMessage', action: ChangeType.create })
    @ApiOperation({ summary: 'Reply to a ticket' })
    @ApiResponse({ status: 201, description: 'Reply added successfully' })
    async replyTicket(
        @CurrentUser() user: CurrentUserData,
        @Param('id') id: string,
        @Body() dto: ReplySupportTicketDto,
    ): Promise<void> {
        return this.commandBus.execute(
            new ReplySupportTicketCommand(user.userId, id, dto),
        );
    }
}
