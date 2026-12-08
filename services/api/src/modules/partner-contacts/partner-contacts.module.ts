// src/modules/partner-contacts/partner-contacts.module.ts
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { BrandEmailModule } from '../brand-email/brand-email.module';
import { PartnerContactsController } from './partner-contacts.controller';
import { PartnerContactsService } from './partner-contacts.service';

// AuthModule for the controller's JwtAuthGuard/RolesGuard (same reason as BrandEmailModule); BrandEmailModule exports ListmonkClient.
@Module({
    imports: [AuthModule, BrandEmailModule],
    controllers: [PartnerContactsController],
    providers: [PartnerContactsService],
})
export class PartnerContactsModule {}
