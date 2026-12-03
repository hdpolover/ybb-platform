import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsUUID, IsString, IsPhoneNumber, IsOptional, IsEmail, IsNotEmpty, IsDateString, IsIn, MaxLength } from 'class-validator';
import { IsEnglishName, IsEnglishText } from '@shared/validators/english-text.validator';

export class ApplyAmbassadorDto {
    @ApiProperty({ description: 'Program ID to apply for', example: 'uuid' })
    @IsUUID()
    programId: string;

    @ApiProperty({ description: 'Full Name', example: 'John Doe' })
    @IsString()
    @IsEnglishName()
    fullName: string;

    @ApiPropertyOptional({ description: 'Phone Number', example: '+123456789' })
    @IsOptional()
    @IsString()
    phoneNumber?: string;

    @ApiPropertyOptional({ description: 'Institution/University', example: 'Harvard' })
    @IsOptional()
    @IsString()
    @IsEnglishText()
    institution?: string;
}

// Admin-facing creation/update DTOs for AmbassadorAdminController.
// These replace inline @Body() object-literal types: an inline TS type erases to
// `Object` at runtime, so Nest's ValidationPipe (whitelist/forbidNonWhitelisted/
// transform) silently skips validation for that param entirely. See
// ambassador-admin.controller.ts create()/update().
export class CreateAmbassadorAdminDto {
    @ApiProperty({ description: 'Ambassador email', example: 'jane@example.com' })
    @IsEmail()
    email: string;

    @ApiProperty({ description: 'Full name', example: 'Jane Doe' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(255)
    fullName: string;

    @ApiProperty({ description: 'Program ID the ambassador is attached to', example: 'uuid' })
    @IsUUID()
    programId: string;

    @ApiPropertyOptional({ description: 'Phone number', example: '+6281234567890' })
    @IsOptional()
    @IsString()
    @MaxLength(25)
    phoneNumber?: string;

    @ApiPropertyOptional({ description: 'Institution/University', example: 'Harvard' })
    @IsOptional()
    @IsString()
    @MaxLength(255)
    institution?: string;

    // Validated against the Prisma Gender enum by the controller's
    // assertValidGender() (kept there for its clean custom error message),
    // not by a class-validator @IsEnum here.
    @ApiPropertyOptional({ description: 'Gender', enum: ['male', 'female'] })
    @IsOptional()
    @IsString()
    gender?: string;

    @ApiPropertyOptional({ description: 'Internal admin notes' })
    @IsOptional()
    @IsString()
    notes?: string;
}

export class UpdateAmbassadorAdminDto {
    @ApiPropertyOptional({ description: 'Full name', example: 'Jane Doe' })
    @IsOptional()
    @IsString()
    @MaxLength(255)
    fullName?: string;

    @ApiPropertyOptional({ description: 'Phone number', example: '+6281234567890' })
    @IsOptional()
    @IsString()
    @MaxLength(25)
    phoneNumber?: string;

    @ApiPropertyOptional({ description: 'Institution/University', example: 'Harvard' })
    @IsOptional()
    @IsString()
    @MaxLength(255)
    institution?: string;

    @ApiPropertyOptional({ description: 'Gender', enum: ['male', 'female'] })
    @IsOptional()
    @IsString()
    gender?: string;

    @ApiPropertyOptional({ description: 'Internal admin notes' })
    @IsOptional()
    @IsString()
    notes?: string;
}

// Ambassador detail's optional monthly-recap window (AmbassadorAdminController
// findOne()). Free-text from/to reaching Prisma unvalidated has bitten this repo
// before (see other admin @Query() DTOs), so both are format-checked here and
// the controller itself rejects from > to (a class-validator decorator can't
// see a sibling field's value without a custom @Validate, and one field pair
// didn't earn a repo-wide cross-field validator).
/**
 * Optional stage-reached window for GET /admin/ambassadors/:id.
 *
 * Note what attaching this DTO changes beyond validation: the global
 * ValidationPipe runs with forbidNonWhitelisted, so that route now REJECTS any
 * query param other than the two below, where previously it had no @Query() at
 * all and ignored everything. Every current caller sends only from/to, so
 * nothing breaks today - but a future caller appending a cache-buster or a
 * tracking param will get a 400, not a silently ignored value.
 */
export class AmbassadorReferralAnalyticsQueryDto {
    @ApiPropertyOptional({ description: 'Start of the stage-reached window (WIB calendar day), e.g. 2026-07-01' })
    @IsOptional()
    @IsDateString()
    from?: string;

    @ApiPropertyOptional({ description: 'End of the stage-reached window (WIB calendar day, inclusive through 23:59:59.999 WIB), e.g. 2026-07-30' })
    @IsOptional()
    @IsDateString()
    to?: string;
}

// The 5 stage-reached buckets the monthly recap can be pivoted on. Mirrors
// StageReachedCounts in ambassador-admin.controller.ts findOne() — same 5
// stages, same "reached", not "currently at" semantics, deliberately
// excluding profileCompletedAt for the same reason findOne() does.
export const AMBASSADOR_RECAP_STAGES = ['referred', 'registered', 'applied', 'accepted', 'completed'] as const;
export type AmbassadorRecapStage = (typeof AMBASSADOR_RECAP_STAGES)[number];

/**
 * Query params for GET /admin/ambassadors/recap.
 *
 * programId is a plain @IsString(), not @IsUUID(), because — like findAll()'s
 * programId — it may arrive as a slug; the controller resolves it the same
 * way findAll() does before anything touches the database.
 */
export class AmbassadorRecapQueryDto {
    @ApiProperty({ description: 'Program id or slug', example: 'meys-7th' })
    @IsString()
    @IsNotEmpty()
    programId: string;

    @ApiPropertyOptional({ description: 'Stage-reached bucket', enum: AMBASSADOR_RECAP_STAGES, default: 'applied' })
    @IsOptional()
    @IsIn(AMBASSADOR_RECAP_STAGES)
    stage?: AmbassadorRecapStage;

    @ApiPropertyOptional({ description: 'Start of the recap window (WIB calendar day), e.g. 2026-07-01. Defaults to 6 calendar months back.' })
    @IsOptional()
    @IsDateString()
    from?: string;

    @ApiPropertyOptional({ description: 'End of the recap window (WIB calendar day, inclusive). Defaults to today.' })
    @IsOptional()
    @IsDateString()
    to?: string;
}

export class AmbassadorDashboardDto {
    @ApiProperty()
    id: string;

    @ApiProperty()
    fullName: string;

    @ApiProperty()
    referralCode: string;

    @ApiProperty()
    totalReferrals: number;

    @ApiProperty()
    successfulReferrals: number;

    @ApiProperty()
    isActive: boolean;

    @ApiPropertyOptional()
    programName?: string;

    @ApiPropertyOptional({ description: 'Name of the programme the share link points at (the brand\'s current registration edition, else the home programme)' })
    shareProgramName?: string;

    @ApiPropertyOptional({ description: 'The unique share link for this ambassador for this program' })
    shareLink?: string;

    @ApiProperty({ type: () => [AmbassadorReferralDto] })
    referrals: AmbassadorReferralDto[];
}

export class AmbassadorReferralDto {
    @ApiProperty()
    id: string;

    @ApiProperty()
    participantId: string;

    @ApiProperty()
    participantName: string;

    @ApiProperty({ description: 'The programme this referral is attributed to — an ambassador\'s single brand-wide code can produce referrals across several programmes' })
    programId: string;

    @ApiProperty()
    programName: string;

    @ApiProperty({ enum: ['referred', 'registered', 'applied', 'accepted', 'completed'] })
    status: string;

    @ApiProperty()
    referredAt: Date;

    @ApiPropertyOptional()
    registeredAt?: Date | null;

    @ApiPropertyOptional()
    appliedAt?: Date | null;

    @ApiPropertyOptional()
    acceptedAt?: Date | null;

    @ApiPropertyOptional()
    completedAt?: Date | null;

    @ApiPropertyOptional()
    daysToRegister?: number | null;

    @ApiPropertyOptional()
    daysToApply?: number | null;

    @ApiPropertyOptional()
    daysToAccept?: number | null;

    @ApiPropertyOptional()
    totalConversionDays?: number | null;
}

export class AmbassadorShareTokenResolutionDto {
    @ApiProperty()
    referralCode: string;
}

export class ReferralCodeValidationDto {
    @ApiProperty({ description: 'Always true; an unknown or inactive code returns 404.' })
    valid: boolean;
}

export class ReferralAttributionDto {
    @ApiProperty({ description: 'True when the code resolves to an active ambassador' })
    valid: boolean;

    @ApiProperty({
        description: 'Display name of the referring ambassador, or null when the code is unknown, inactive, deleted, or belongs to another program',
        nullable: true,
        example: 'Jane Ambassador',
    })
    referredByName: string | null;
}
