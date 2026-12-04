import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsEnum, IsOptional, IsString, IsUUID, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { Prisma, SupportTicketPriority, SupportTicketStatus } from '@prisma/client';
import { JwtAuthGuard } from '@modules/auth/infrastructure/guards/jwt-auth.guard';
import { RolesGuard } from '@modules/auth/infrastructure/guards/roles.guard';
import { Roles } from '@modules/auth/application/decorators/roles.decorator';
import { UserRole } from '@core/entities/user.entity';
import { CurrentUser, CurrentUserData } from '@shared/decorators/current-user.decorator';
import { AuditTrail } from '@shared/decorators/audit-trail.decorator';
import { ChangeType } from '@prisma/client';
import { PrismaService } from '@shared/infrastructure/prisma/prisma.service';
import { PrismaReadService } from '@shared/infrastructure/prisma/prisma-read.service';
import { assertProgramPermission } from '@shared/guards/admin-permission.guard';
import { RabbitMQProducerService } from '@shared/infrastructure/rabbitmq/rabbitmq-producer.service';
import { resolveActiveProgramContact } from '@shared/utils/resolve-active-program-contact';
import { buildMessagePreview, isAwaitingReply, parseAssigneeFilter, parseSort } from './support-ticket-inbox.helpers';
import { SUPPORT_MESSAGE_MAX_LENGTH } from './dto/support-ticket.dto';

class SupportTicketAttachmentInputDto {
  @IsString()
  fileId: string;

  @IsString()
  fileName: string;

  @IsString()
  fileUrl: string;

  @IsOptional()
  @IsString()
  mimeType?: string;

  @IsOptional()
  @IsString()
  uploadedAt?: string;
}

class AdminReplySupportTicketDto {
  @IsString()
  @MaxLength(SUPPORT_MESSAGE_MAX_LENGTH)
  message: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SupportTicketAttachmentInputDto)
  attachments?: SupportTicketAttachmentInputDto[];

  @IsOptional()
  isInternalNote?: boolean;
}

class AdminUpdateSupportTicketDto {
  @IsOptional()
  @IsEnum(SupportTicketStatus)
  status?: SupportTicketStatus;

  @IsOptional()
  @IsEnum(SupportTicketPriority)
  priority?: SupportTicketPriority;

  @IsOptional()
  @IsUUID()
  assignedTo?: string | null;

  @IsOptional()
  @IsString()
  resolution?: string | null;

  @IsOptional()
  @IsString()
  closedReason?: string | null;

  @IsOptional()
  @IsBoolean()
  pinned?: boolean;
}

type AdminRef = { id: string; fullName: string };

type SupportTicketAttachmentResponse = {
  fileId: string;
  fileName: string;
  fileUrl: string;
  mimeType?: string;
  uploadedAt?: string;
};

// Mirrors programWritePermissions.support in admin-dashboard/lib/admin-access.ts.
const SUPPORT_WRITE_PERMISSIONS = ['support:write'];
// Read-level twin: the dashboard's "support-tickets" menu rule
// (menuPermissionRules in admin-dashboard/lib/admin-access.ts). Tickets carry
// participant names, emails and message bodies. admin.manage is platform tier,
// which assertProgramPermission lets through anyway; it is listed to match the rule.
const SUPPORT_READ_PERMISSIONS = ['support:read', 'support:write', 'admin.manage'];

@ApiTags('Support')
@Controller('admin/programs/:programId/support-tickets')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@ApiBearerAuth()
export class AdminSupportTicketsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rabbitmqProducer: RabbitMQProducerService,
    private readonly prismaRead: PrismaReadService,
  ) {}

  // Replying, changing status and deleting are support work: being assigned to
  // the program (assertProgramAdminAccess) is not enough. Platform tier passes.
  private async assertSupportWrite(user: CurrentUserData, programId: string): Promise<void> {
    if (this.isSuperAdmin(user)) return;
    await assertProgramPermission(this.prismaRead, user, programId, SUPPORT_WRITE_PERMISSIONS);
  }

  // Scope first (assertProgramAdminAccess, 404/403 as before), then the
  // permission, so an out-of-scope programme still answers like it did.
  private async assertSupportRead(user: CurrentUserData, programId: string): Promise<void> {
    if (this.isSuperAdmin(user)) return;
    await assertProgramPermission(this.prismaRead, user, programId, SUPPORT_READ_PERMISSIONS);
  }

  private isJsonObject(value: Prisma.JsonValue): value is Prisma.JsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private isSuperAdmin(user: CurrentUserData): boolean {
    if (Array.isArray(user.role)) {
      return user.role.includes(UserRole.SUPER_ADMIN);
    }

    return user.role === UserRole.SUPER_ADMIN;
  }

  private async getProgramParticipantIds(programId: string): Promise<string[]> {
    const applications = await this.prisma.participantApplication.findMany({
      where: {
        programId,
        deletedAt: null,
      },
      select: {
        participantId: true,
      },
      distinct: ['participantId'],
    });

    return applications.map((application) => application.participantId);
  }

  private buildProgramScopeWhere(programId: string, participantIdsInProgram: string[]): Prisma.SupportTicketWhereInput {
    const scope: Prisma.SupportTicketWhereInput[] = [{ programId }];

    if (participantIdsInProgram.length > 0) {
      scope.push({
        programId: null,
        participantId: { in: participantIdsInProgram },
      });
    }

    return { OR: scope };
  }

  private async assertProgramAdminAccess(user: CurrentUserData, programId: string): Promise<{ adminId: string; adminName: string }> {
    const admin = await this.prisma.admin.findUnique({
      where: { userId: user.userId },
      select: {
        id: true,
        fullName: true,
        adminPrograms: {
          where: {
            programId,
            removedAt: null,
          },
          select: { id: true },
        },
      },
    });

    if (!admin) {
      throw new ForbiddenException('Admin profile not found.');
    }

    if (!this.isSuperAdmin(user) && admin.adminPrograms.length === 0) {
      throw new ForbiddenException('You are not assigned to this program.');
    }

    return { adminId: admin.id, adminName: admin.fullName };
  }

  private normalizeAttachments(value: Prisma.JsonValue): SupportTicketAttachmentResponse[] {
    if (!Array.isArray(value)) return [];

    return value
      .map((item, index): SupportTicketAttachmentResponse | null => {
        if (!this.isJsonObject(item)) return null;

        const fileUrl = typeof item.fileUrl === 'string' ? item.fileUrl : '';
        const fileName = typeof item.fileName === 'string' ? item.fileName : `Attachment ${index + 1}`;
        const fileId = typeof item.fileId === 'string' ? item.fileId : `${fileUrl}-${index}`;

        const normalized: SupportTicketAttachmentResponse = {
          fileId,
          fileName,
          fileUrl,
        };

        if (typeof item.mimeType === 'string') {
          normalized.mimeType = item.mimeType;
        }

        if (typeof item.uploadedAt === 'string') {
          normalized.uploadedAt = item.uploadedAt;
        }

        return normalized;
      })
      .filter(
        (attachment): attachment is SupportTicketAttachmentResponse =>
          attachment !== null && attachment.fileUrl.length > 0,
      );
  }

  // Shared by list and counts. `status` is list-only, so counts stay per-status.
  private async buildTicketListWhere(
    programId: string,
    adminId: string,
    filters: { status?: string; priority?: string; search?: string; assignee?: string },
  ): Promise<Prisma.SupportTicketWhereInput> {
    const { status, priority, search, assignee } = filters;
    const assigneeWhere = parseAssigneeFilter(assignee, adminId);
    const trimmedSearch = search?.trim();
    const participantIdsInProgram = await this.getProgramParticipantIds(programId);
    const scopeWhere = this.buildProgramScopeWhere(programId, participantIdsInProgram);

    const where: Prisma.SupportTicketWhereInput = {
      deletedAt: null,
      AND: [scopeWhere],
      ...(status && Object.values(SupportTicketStatus).includes(status as SupportTicketStatus)
        ? { status: status as SupportTicketStatus }
        : {}),
      ...(priority && Object.values(SupportTicketPriority).includes(priority as SupportTicketPriority)
        ? { priority: priority as SupportTicketPriority }
        : {}),
      ...assigneeWhere,
    };

    if (trimmedSearch) {
      const matchedParticipants = await this.prisma.participant.findMany({
        where: {
          OR: [
            { fullName: { contains: trimmedSearch, mode: 'insensitive' } },
            { user: { email: { contains: trimmedSearch, mode: 'insensitive' } } },
          ],
        },
        select: { id: true },
        take: 100,
      });

      const participantIds = matchedParticipants.map((participant) => participant.id);
      const existingAnd = Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : [];
      where.AND = [
        ...existingAnd,
        {
          OR: [
            { ticketNumber: { contains: trimmedSearch, mode: 'insensitive' } },
            { subject: { contains: trimmedSearch, mode: 'insensitive' } },
            { category: { contains: trimmedSearch, mode: 'insensitive' } },
            { subCategory: { contains: trimmedSearch, mode: 'insensitive' } },
            ...(participantIds.length > 0 ? [{ participantId: { in: participantIds } }] : []),
          ],
        },
      ];
    }

    return where;
  }

  // Admins who can take a ticket in this program. Names only, never email or role.
  private findAssignableAdmins(programId: string): Promise<AdminRef[]> {
    return this.prisma.admin.findMany({
      where: {
        deletedAt: null,
        deactivatedAt: null,
        adminPrograms: { some: { programId, removedAt: null } },
      },
      select: { id: true, fullName: true },
    });
  }

  // One query for the whole page. An id with no admin row keeps a null name.
  private async resolveAssignees(assigneeIds: Array<string | null>): Promise<Map<string, string>> {
    const ids = Array.from(new Set(assigneeIds.filter((id): id is string => Boolean(id))));
    if (ids.length === 0) return new Map();
    const admins = await this.prisma.admin.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } });
    return new Map(admins.map((admin) => [admin.id, admin.fullName]));
  }

  @Get()
  @ApiOperation({ summary: 'Admin: list support tickets for a program' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'status', required: false, enum: SupportTicketStatus })
  @ApiQuery({ name: 'priority', required: false, enum: SupportTicketPriority })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'sort', required: false, enum: ['recent', 'waiting'] })
  @ApiQuery({ name: 'assignee', required: false, type: String, description: "'me', 'unassigned' or an admin id" })
  @ApiResponse({ status: 200, description: 'Paginated support tickets' })
  async list(
    @CurrentUser() user: CurrentUserData,
    @Param('programId') programId: string,
    @Query('page') pageRaw?: string,
    @Query('limit') limitRaw?: string,
    @Query('status') status?: string,
    @Query('priority') priority?: string,
    @Query('search') search?: string,
    @Query('sort') sortRaw?: string,
    @Query('assignee') assignee?: string,
  ) {
    const { adminId } = await this.assertProgramAdminAccess(user, programId);
    await this.assertSupportRead(user, programId);

    const sort = parseSort(sortRaw);
    const page = Math.max(1, Number(pageRaw || 1));
    const limit = Math.min(100, Math.max(1, Number(limitRaw || 20)));
    const where = await this.buildTicketListWhere(programId, adminId, { status, priority, search, assignee });

    const [items, total] = await this.prisma.$transaction([
      this.prisma.supportTicket.findMany({
        where,
        include: {
          // Latest message the participant could see: internal notes never count as activity
          messages: {
            where: { isInternalNote: false, deletedAt: null },
            take: 1,
            orderBy: { createdAt: 'desc' },
            select: { message: true, isFromAdmin: true, createdAt: true },
          },
        },
        // Pinned first, then last activity (or longest-waiting for sort=waiting)
        orderBy: [
          { pinnedAt: { sort: 'desc', nulls: 'last' } },
          { updatedAt: sort === 'waiting' ? 'asc' : 'desc' },
          { createdAt: 'desc' },
          { id: 'desc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.supportTicket.count({ where }),
    ]);

    const participantIds = Array.from(new Set(items.map((item) => item.participantId)));
    const participants = await this.prisma.participant.findMany({
      where: { id: { in: participantIds } },
      select: {
        id: true,
        fullName: true,
        user: { select: { email: true } },
      },
    });
    const participantById = new Map(participants.map((participant) => [participant.id, participant]));
    const assigneeNameById = await this.resolveAssignees(items.map((item) => item.assignedTo));

    return {
      data: items.map((item) => {
        const participant = participantById.get(item.participantId);
        const lastPublicMessage = item.messages[0];
        return {
          id: item.id,
          ticketNumber: item.ticketNumber,
          category: item.category,
          subCategory: item.subCategory,
          subject: item.subject,
          status: item.status,
          priority: item.priority,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          participant: participant
            ? {
                id: participant.id,
                fullName: participant.fullName,
                email: participant.user.email,
              }
            : null,
          isPinned: item.pinnedAt !== null,
          assignee: item.assignedTo ? { id: item.assignedTo, name: assigneeNameById.get(item.assignedTo) ?? null } : null,
          lastMessage: lastPublicMessage
            ? {
                preview: buildMessagePreview(lastPublicMessage.message),
                isFromAdmin: lastPublicMessage.isFromAdmin,
                createdAt: lastPublicMessage.createdAt,
              }
            : null,
          awaitingReply: isAwaitingReply(item.status, lastPublicMessage),
          lastMessageAt: lastPublicMessage?.createdAt ?? item.updatedAt,
        };
      }),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  // Declared before ':id' so these static paths are not read as a ticket id.
  @Get('counts')
  @ApiOperation({ summary: 'Admin: ticket counts per status (ignores the status filter)' })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'priority', required: false, enum: SupportTicketPriority })
  @ApiQuery({ name: 'assignee', required: false, type: String, description: "'me', 'unassigned' or an admin id" })
  @ApiResponse({ status: 200, description: 'Counts per status plus all' })
  async counts(
    @CurrentUser() user: CurrentUserData,
    @Param('programId') programId: string,
    @Query('search') search?: string,
    @Query('priority') priority?: string,
    @Query('assignee') assignee?: string,
  ) {
    const { adminId } = await this.assertProgramAdminAccess(user, programId);
    await this.assertSupportRead(user, programId);
    const where = await this.buildTicketListWhere(programId, adminId, { priority, search, assignee });

    const groups = await this.prisma.supportTicket.groupBy({ by: ['status'], where, _count: { _all: true } });

    const counts: Record<SupportTicketStatus, number> = {
      open: 0,
      in_progress: 0,
      waiting_response: 0,
      resolved: 0,
      closed: 0,
    };
    for (const group of groups) {
      counts[group.status] = group._count._all;
    }

    return { all: Object.values(counts).reduce((sum, n) => sum + n, 0), ...counts };
  }

  @Get('assignees')
  @ApiOperation({ summary: 'Admin: admins a ticket can be assigned to in this program' })
  @ApiResponse({ status: 200, description: 'Assignable admins, id and name only' })
  async assignees(@CurrentUser() user: CurrentUserData, @Param('programId') programId: string) {
    const { adminId, adminName } = await this.assertProgramAdminAccess(user, programId);
    await this.assertSupportRead(user, programId);
    const admins = await this.findAssignableAdmins(programId);

    // A super admin is not assigned to the program but can still take a ticket.
    const all = admins.some((admin) => admin.id === adminId) ? admins : [...admins, { id: adminId, fullName: adminName }];
    return all
      .map((admin) => ({ id: admin.id, name: admin.fullName }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  @Get(':id')
  @ApiOperation({ summary: 'Admin: get support ticket detail for a program' })
  @ApiResponse({ status: 200, description: 'Support ticket detail' })
  async getDetail(
    @CurrentUser() user: CurrentUserData,
    @Param('programId') programId: string,
    @Param('id') id: string,
  ) {
    await this.assertProgramAdminAccess(user, programId);
    await this.assertSupportRead(user, programId);
    const participantIdsInProgram = await this.getProgramParticipantIds(programId);
    const scopeWhere = this.buildProgramScopeWhere(programId, participantIdsInProgram);

    const ticket = await this.prisma.supportTicket.findFirst({
      where: {
        id,
        deletedAt: null,
        AND: [scopeWhere],
      },
      include: {
        messages: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!ticket) {
      throw new NotFoundException('Support ticket not found.');
    }

    const participant = await this.prisma.participant.findUnique({
      where: { id: ticket.participantId },
      select: {
        id: true,
        fullName: true,
        user: { select: { email: true } },
      },
    });

    const assigneeNameById = await this.resolveAssignees([ticket.assignedTo]);

    return {
      id: ticket.id,
      ticketNumber: ticket.ticketNumber,
      category: ticket.category,
      subCategory: ticket.subCategory,
      subject: ticket.subject,
      description: ticket.description,
      status: ticket.status,
      priority: ticket.priority,
      resolution: ticket.resolution,
      closedReason: ticket.closedReason,
      assignedTo: ticket.assignedTo,
      assignee: ticket.assignedTo ? { id: ticket.assignedTo, name: assigneeNameById.get(ticket.assignedTo) ?? null } : null,
      isPinned: ticket.pinnedAt !== null,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      resolvedAt: ticket.resolvedAt,
      closedAt: ticket.closedAt,
      participant: participant
        ? {
            id: participant.id,
            fullName: participant.fullName,
            email: participant.user.email,
          }
        : null,
      messages: ticket.messages.map((message) => ({
        id: message.id,
        message: message.message,
        isFromAdmin: message.isFromAdmin,
        isInternalNote: message.isInternalNote,
        senderId: message.senderId,
        senderName: message.senderName,
        createdAt: message.createdAt,
        attachments: this.normalizeAttachments(message.attachments),
      })),
    };
  }

  @Post(':id/messages')
  @ApiOperation({ summary: 'Admin: reply to support ticket' })
  @ApiResponse({ status: 201, description: 'Reply created' })
  @AuditTrail({ entityType: 'SupportTicketMessage', action: ChangeType.create })
  async reply(
    @CurrentUser() user: CurrentUserData,
    @Param('programId') programId: string,
    @Param('id') id: string,
    @Body() dto: AdminReplySupportTicketDto,
  ) {
    const { adminId, adminName } = await this.assertProgramAdminAccess(user, programId);
    await this.assertSupportWrite(user, programId);
    const participantIdsInProgram = await this.getProgramParticipantIds(programId);
    const scopeWhere = this.buildProgramScopeWhere(programId, participantIdsInProgram);

    const ticket = await this.prisma.supportTicket.findFirst({
      where: {
        id,
        deletedAt: null,
        AND: [scopeWhere],
      },
      select: {
        id: true,
        ticketNumber: true,
        subject: true,
        status: true,
        participantId: true,
        programId: true,
      },
    });

    if (!ticket) {
      throw new NotFoundException('Support ticket not found.');
    }

    const message = dto.message?.trim();
    if (!message) {
      throw new BadRequestException('message is required');
    }

    const isInternalNote = dto.isInternalNote === true;
    const attachments = (dto.attachments ?? []) as unknown as Prisma.InputJsonValue;

    const messageData: Prisma.SupportTicketMessageUncheckedCreateInput = {
      ticketId: ticket.id,
      message,
      isFromAdmin: true,
      isInternalNote,
      senderId: adminId,
      senderName: adminName,
      attachments,
      isRead: false,
    };

    if (isInternalNote) {
      // A note is not a reply: it must not change status, bump updatedAt or notify anyone.
      await this.prisma.supportTicketMessage.create({ data: messageData });
    } else {
      await this.prisma.$transaction(async (tx) => {
        await tx.supportTicketMessage.create({ data: messageData });

        if (ticket.status !== SupportTicketStatus.closed) {
          await tx.supportTicket.update({
            where: { id: ticket.id },
            data: { status: SupportTicketStatus.waiting_response },
          });
        }
      });
    }

    if (!isInternalNote) {
      const participantUser = await this.prisma.participant.findUnique({
        where: { id: ticket.participantId },
        select: {
          fullName: true,
          user: { select: { email: true, brandId: true, brand: { select: { name: true, websiteUrl: true, logoUrl: true } } } },
        },
      });

      if (participantUser?.user?.email) {
        const activeProgramContact = await resolveActiveProgramContact(this.prisma, participantUser.user.brandId);
        await this.rabbitmqProducer.emit('support.ticket.replied', {
          ticketId: ticket.id,
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject,
          status: SupportTicketStatus.waiting_response,
          actorRole: 'admin',
          responderName: adminName,
          messagePreview: message.length > 200 ? `${message.slice(0, 200)}...` : message,
          email: participantUser.user.email,
          name: participantUser.fullName || 'Participant',
          brand: participantUser.user.brand
            ? {
                name: participantUser.user.brand.name,
                websiteUrl: participantUser.user.brand.websiteUrl,
                logoUrl: participantUser.user.brand.logoUrl,
                contactEmail: activeProgramContact.contactEmail,
              }
            : undefined,
        });
      }
    }

    return { success: true };
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Admin: update support ticket status/priority' })
  @ApiResponse({ status: 200, description: 'Support ticket updated' })
  @AuditTrail({ entityType: 'SupportTicket', action: ChangeType.update })
  async update(
    @CurrentUser() user: CurrentUserData,
    @Param('programId') programId: string,
    @Param('id') id: string,
    @Body() dto: AdminUpdateSupportTicketDto,
  ) {
    const { adminId } = await this.assertProgramAdminAccess(user, programId);
    await this.assertSupportWrite(user, programId);
    const participantIdsInProgram = await this.getProgramParticipantIds(programId);
    const scopeWhere = this.buildProgramScopeWhere(programId, participantIdsInProgram);

    const ticket = await this.prisma.supportTicket.findFirst({
      where: {
        id,
        deletedAt: null,
        AND: [scopeWhere],
      },
      select: {
        id: true,
        ticketNumber: true,
        subject: true,
        status: true,
        participantId: true,
        pinnedAt: true,
        updatedAt: true,
      },
    });

    if (!ticket) {
      throw new NotFoundException('Support ticket not found.');
    }

    if (
      dto.status === undefined &&
      dto.priority === undefined &&
      dto.assignedTo === undefined &&
      dto.resolution === undefined &&
      dto.closedReason === undefined &&
      dto.pinned === undefined
    ) {
      throw new BadRequestException('At least one field is required.');
    }

    if (dto.assignedTo) {
      const assignable = await this.findAssignableAdmins(programId);
      const requestedId = dto.assignedTo.toLowerCase();
      if (requestedId !== adminId && !assignable.some((admin) => admin.id === requestedId)) {
        throw new BadRequestException('assignedTo must be an admin assigned to this program.');
      }
    }

    const previousStatus = ticket.status;
    const data: Prisma.SupportTicketUpdateInput = {};

    if (dto.status !== undefined) {
      data.status = dto.status;

      if (dto.status === SupportTicketStatus.resolved) {
        data.resolvedAt = new Date();
        data.resolvedBy = adminId;
        data.closedAt = null;
        data.closedBy = null;
      } else if (dto.status === SupportTicketStatus.closed) {
        data.closedAt = new Date();
        data.closedBy = adminId;
        if (dto.closedReason !== undefined) {
          data.closedReason = dto.closedReason;
        }
        if (dto.resolution !== undefined) {
          data.resolution = dto.resolution;
        }
      } else {
        data.resolvedAt = null;
        data.resolvedBy = null;
        data.closedAt = null;
        data.closedBy = null;
        data.closedReason = null;
      }
    }

    if (dto.priority !== undefined) {
      data.priority = dto.priority;
    }

    if (dto.assignedTo !== undefined) {
      data.assignedTo = dto.assignedTo || null;
    }

    if (dto.resolution !== undefined) {
      data.resolution = dto.resolution || null;
    }

    if (dto.closedReason !== undefined) {
      data.closedReason = dto.closedReason || null;
    }

    if (dto.pinned === true && !ticket.pinnedAt) {
      data.pinnedAt = new Date();
      data.pinnedBy = adminId;
    } else if (dto.pinned === false) {
      data.pinnedAt = null;
      data.pinnedBy = null;
    }

    // Pinning or assigning is not ticket activity: write updatedAt back so the
    // @updatedAt bump does not move the ticket in the last-activity order.
    const isActivity =
      dto.status !== undefined ||
      dto.priority !== undefined ||
      dto.resolution !== undefined ||
      dto.closedReason !== undefined;
    if (!isActivity) {
      data.updatedAt = ticket.updatedAt;
    }

    const updated = await this.prisma.supportTicket.update({
      where: { id: ticket.id },
      data,
    });

    if (dto.status !== undefined && dto.status !== previousStatus) {
      const participantUser = await this.prisma.participant.findUnique({
        where: { id: ticket.participantId },
        select: {
          fullName: true,
          user: { select: { email: true, brandId: true, brand: { select: { name: true, websiteUrl: true, logoUrl: true } } } },
        },
      });

      if (participantUser?.user?.email) {
        const activeProgramContact = await resolveActiveProgramContact(this.prisma, participantUser.user.brandId);
        await this.rabbitmqProducer.emit('support.ticket.status-updated', {
          ticketId: updated.id,
          ticketNumber: updated.ticketNumber,
          subject: updated.subject,
          previousStatus,
          status: updated.status,
          email: participantUser.user.email,
          name: participantUser.fullName || 'Participant',
          brand: participantUser.user.brand
            ? {
                name: participantUser.user.brand.name,
                websiteUrl: participantUser.user.brand.websiteUrl,
                logoUrl: participantUser.user.brand.logoUrl,
                contactEmail: activeProgramContact.contactEmail,
              }
            : undefined,
        });
      }
    }

    return {
      id: updated.id,
      ticketNumber: updated.ticketNumber,
      status: updated.status,
      priority: updated.priority,
      resolution: updated.resolution,
      closedReason: updated.closedReason,
      assignedTo: updated.assignedTo,
      isPinned: updated.pinnedAt !== null,
      updatedAt: updated.updatedAt,
      resolvedAt: updated.resolvedAt,
      closedAt: updated.closedAt,
    };
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Admin: soft-delete support ticket' })
  @ApiResponse({ status: 204, description: 'Support ticket deleted' })
  @AuditTrail({ entityType: 'SupportTicket', action: ChangeType.delete })
  async delete(
    @CurrentUser() user: CurrentUserData,
    @Param('programId') programId: string,
    @Param('id') id: string,
  ): Promise<void> {
    await this.assertProgramAdminAccess(user, programId);
    await this.assertSupportWrite(user, programId);
    const participantIdsInProgram = await this.getProgramParticipantIds(programId);
    const scopeWhere = this.buildProgramScopeWhere(programId, participantIdsInProgram);

    const ticket = await this.prisma.supportTicket.findFirst({
      where: {
        id,
        deletedAt: null,
        AND: [scopeWhere],
      },
      select: { id: true },
    });

    if (!ticket) {
      throw new NotFoundException('Support ticket not found.');
    }

    await this.prisma.supportTicket.update({
      where: { id: ticket.id },
      data: { deletedAt: new Date() },
    });
  }
}
