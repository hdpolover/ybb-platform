// src/modules/reminders/presentation/participant-reminders.controller.ts
import { AuditTrail } from '@shared/decorators/audit-trail.decorator';
import { ChangeType } from '@prisma/client';
import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { Request as ExpressRequest } from 'express';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '@modules/auth/infrastructure/guards/jwt-auth.guard';
import { RolesGuard } from '@modules/auth/infrastructure/guards/roles.guard';
import { Roles } from '@modules/auth/application/decorators/roles.decorator';
import { UserRole } from '@core/entities/user.entity';
import { AdminScopeGuard, ScopedBy } from '@shared/guards/admin-scope.guard';
import { AdminPermissionGuard, RequiresProgramPermission } from '@shared/guards/admin-permission.guard';
import { ParticipantReminderService } from '../application/services/participant-reminder.service';
import {
  CreateParticipantReminderDto,
  PreviewParticipantEmailDto,
  ReminderAudienceRequestDto,
  UpdateParticipantReminderDto,
} from '../application/dto/participant-reminder.dto';

/**
 * Every route here is admin-only (JWT + role guard) and no route that can cause
 * mail to be sent is a GET. Scheduling is a POST/PUT that writes a send
 * time; the actual fan-out happens later, in-process, from
 * ParticipantReminderDispatchService's cron. `sendNow` on create/update only
 * schedules for the current moment: the next cron tick (within a minute) claims
 * it and drips it out, 200 recipients a minute, so nothing is sent inside the
 * request. Cancel stays possible while an email is sending.
 */
// Mirrored by programWritePermissions.reminders in
// services/admin-dashboard/lib/admin-access.ts; keep the two in step.
const REMINDER_WRITE_PERMISSIONS = ['participants:write', 'program:write'];
// Reads (audience, preview, list, get) expose applicant names and emails. Mirrors the dashboard's
// menuPermissionRules.participants in services/admin-dashboard/lib/admin-access.ts; keep in step.
const PARTICIPANT_EMAIL_READ_PERMISSIONS = ['participants:read', 'participants:write', 'applications:read', 'program:write'];

@ApiTags('Participant Reminders')
@Controller('programs')
export class ParticipantRemindersController {
  constructor(private readonly reminderService: ParticipantReminderService) {}

  /** POST, not GET: the filters are a nested object that does not fit a query string. Writes nothing. */
  @Post(':programId/reminders/audience')
  @UseGuards(JwtAuthGuard, RolesGuard, AdminScopeGuard, AdminPermissionGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ScopedBy('program', 'programId')
  @RequiresProgramPermission(PARTICIPANT_EMAIL_READ_PERMISSIONS)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Preview who would receive an email for the given filters: people count plus a capped list',
  })
  async getAudience(@Param('programId') programId: string, @Body() dto: ReminderAudienceRequestDto) {
    return this.reminderService.previewAudience(programId, dto.filters);
  }

  /**
   * POST, not GET, purely because the draft subject/body travel in the body —
   * it renders the tokens and returns text, and writes nothing.
   */
  @Post(':programId/reminders/preview')
  @UseGuards(JwtAuthGuard, RolesGuard, AdminScopeGuard, AdminPermissionGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ScopedBy('program', 'programId')
  @RequiresProgramPermission(PARTICIPANT_EMAIL_READ_PERMISSIONS)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Render a draft subject/body against the first real recipient (sends nothing)',
  })
  async previewMessage(
    @Param('programId') programId: string,
    @Body() dto: PreviewParticipantEmailDto,
  ) {
    return this.reminderService.previewMessage(programId, dto.subject, dto.body, dto.filters);
  }

  @Get(':programId/reminders')
  @UseGuards(JwtAuthGuard, RolesGuard, AdminScopeGuard, AdminPermissionGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ScopedBy('program', 'programId')
  @RequiresProgramPermission(PARTICIPANT_EMAIL_READ_PERMISSIONS)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List participant reminders for a program, paginated and filterable' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Capped at 100' })
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'search', required: false, type: String, description: 'Subject substring match' })
  async list(
    @Param('programId') programId: string,
    @Query('page') pageRaw?: string,
    @Query('limit') limitRaw?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.reminderService.list(programId, {
      page: pageRaw !== undefined ? Number(pageRaw) : undefined,
      limit: limitRaw !== undefined ? Number(limitRaw) : undefined,
      status,
      search,
    });
  }

  @Get(':programId/reminders/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, AdminScopeGuard, AdminPermissionGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ScopedBy('program', 'programId')
  @RequiresProgramPermission(PARTICIPANT_EMAIL_READ_PERMISSIONS)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'One email with its send summary (the delivery log is paged at :id/recipients)',
  })
  async get(@Param('programId') programId: string, @Param('id') reminderId: string) {
    return this.reminderService.get(programId, reminderId);
  }

  @Get(':programId/reminders/:id/recipients')
  @UseGuards(JwtAuthGuard, RolesGuard, AdminScopeGuard, AdminPermissionGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ScopedBy('program', 'programId')
  @RequiresProgramPermission(PARTICIPANT_EMAIL_READ_PERMISSIONS)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'One page of an email\'s per-recipient delivery log, optionally filtered by send status' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Default 50, capped at 100' })
  @ApiQuery({ name: 'status', required: false, type: String, description: 'queued | pending | sent | failed | cancelled' })
  async getRecipients(
    @Param('programId') programId: string,
    @Param('id') reminderId: string,
    @Query('page') pageRaw?: string,
    @Query('limit') limitRaw?: string,
    @Query('status') status?: string,
  ) {
    return this.reminderService.getRecipients(programId, reminderId, {
      page: pageRaw !== undefined ? Number(pageRaw) : undefined,
      limit: limitRaw !== undefined ? Number(limitRaw) : undefined,
      status,
    });
  }

  @Post(':programId/reminders')
  @AuditTrail({ entityType: 'ParticipantReminder', action: ChangeType.create, idParam: 'programId' })
  @UseGuards(JwtAuthGuard, RolesGuard, AdminScopeGuard, AdminPermissionGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ScopedBy('program', 'programId')
  @RequiresProgramPermission(REMINDER_WRITE_PERMISSIONS)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Create an email: a draft, or scheduled when sendNow/scheduledAt is given (needs expectedCount)',
  })
  async create(
    @Param('programId') programId: string,
    @Body() dto: CreateParticipantReminderDto,
    @Request() req: ExpressRequest & { user: { id: string } },
  ) {
    return this.reminderService.create(programId, dto, req.user.id);
  }

  @Put(':programId/reminders/:id')
  @AuditTrail({ entityType: 'ParticipantReminder', action: ChangeType.update })
  @UseGuards(JwtAuthGuard, RolesGuard, AdminScopeGuard, AdminPermissionGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ScopedBy('program', 'programId')
  @RequiresProgramPermission(REMINDER_WRITE_PERMISSIONS)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Edit a draft, scheduled or failed email, or (re)set its send time (needs expectedCount)',
  })
  async update(
    @Param('programId') programId: string,
    @Param('id') reminderId: string,
    @Body() dto: UpdateParticipantReminderDto,
  ) {
    return this.reminderService.update(programId, reminderId, dto);
  }

  @Post(':programId/reminders/:id/cancel')
  @AuditTrail({ entityType: 'ParticipantReminder', action: ChangeType.status_change })
  @UseGuards(JwtAuthGuard, RolesGuard, AdminScopeGuard, AdminPermissionGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ScopedBy('program', 'programId')
  @RequiresProgramPermission(REMINDER_WRITE_PERMISSIONS)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Cancel a draft, scheduled, failed or sending email (sending: the rest of the audience is not sent; 409 once sent or cancelled)',
  })
  async cancel(@Param('programId') programId: string, @Param('id') reminderId: string) {
    return this.reminderService.cancel(programId, reminderId);
  }
}
