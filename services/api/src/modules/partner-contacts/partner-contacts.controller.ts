// src/modules/partner-contacts/partner-contacts.controller.ts
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '@modules/auth/infrastructure/guards/jwt-auth.guard';
import { RolesGuard } from '@modules/auth/infrastructure/guards/roles.guard';
import { Roles } from '@modules/auth/application/decorators/roles.decorator';
import { UserRole } from '@core/entities/user.entity';
import { CurrentUser, CurrentUserData } from '@shared/decorators/current-user.decorator';
import { AdminScopeGuard } from '@shared/guards/admin-scope.guard';
import { CONTACTS_MANAGE_PERMISSIONS, assertAdminPermission } from '@shared/guards/admin-permission.guard';
import { PrismaReadService } from '@shared/infrastructure/prisma/prisma-read.service';
import {
    AddPartnerContactsDto,
    AddPartnerContactsResponse,
    ListPartnerContactsQuery,
    ListPartnerContactsResponse,
    PartnerContactDto,
    PartnerContactFieldsDto,
} from './partner-contacts.dto';
import { PartnerContactsService } from './partner-contacts.service';

// Global (not program-scoped) feature: the guards authenticate, the handlers check contacts:manage.
// No @AuditTrail: it stores the response as afterState, which here holds email addresses.
@ApiTags('Partner Contacts')
@Controller('admin/partner-contacts')
@UseGuards(JwtAuthGuard, RolesGuard, AdminScopeGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@ApiBearerAuth()
export class PartnerContactsController {
    constructor(
        private readonly service: PartnerContactsService,
        private readonly prismaRead: PrismaReadService,
    ) {}

    @Get()
    @ApiOperation({ summary: 'List and search partner/campus contacts' })
    async list(@CurrentUser() user: CurrentUserData, @Query() query: ListPartnerContactsQuery): Promise<ListPartnerContactsResponse> {
        await assertAdminPermission(this.prismaRead, user, CONTACTS_MANAGE_PERMISSIONS);
        return this.service.list(query);
    }

    @Post()
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'Add up to 500 contacts; returns a per-row outcome' })
    async add(@CurrentUser() user: CurrentUserData, @Body() dto: AddPartnerContactsDto): Promise<AddPartnerContactsResponse> {
        await assertAdminPermission(this.prismaRead, user, CONTACTS_MANAGE_PERMISSIONS);
        return this.service.add(dto, user);
    }

    @Patch(':id')
    @ApiOperation({ summary: 'Edit a contact (Listmonk subscriber id)' })
    async update(
        @CurrentUser() user: CurrentUserData,
        @Param('id', ParseIntPipe) id: number,
        @Body() dto: PartnerContactFieldsDto,
    ): Promise<PartnerContactDto> {
        await assertAdminPermission(this.prismaRead, user, CONTACTS_MANAGE_PERMISSIONS);
        return this.service.update(id, dto, user);
    }

    @Delete(':id')
    @ApiOperation({ summary: 'Unsubscribe a contact from the partner list (never a hard delete)' })
    async remove(
        @CurrentUser() user: CurrentUserData,
        @Param('id', ParseIntPipe) id: number,
    ): Promise<{ id: number; status: 'unsubscribed' }> {
        await assertAdminPermission(this.prismaRead, user, CONTACTS_MANAGE_PERMISSIONS);
        return this.service.remove(id, user);
    }
}
