// src/modules/partner-contacts/partner-contacts.dto.ts
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { CONTACT_STATUSES, CONTACT_TYPES, ContactStatus, ContactType, RowOutcome, SkipReason } from './contact-email-check';

export const MAX_ADD_ROWS = 500;
const COUNTRY_PATTERN = /^[A-Z]{2}$/;

export class PartnerContactFieldsDto {
    @IsOptional() @IsString() @MaxLength(200)
    name?: string;

    @IsOptional() @IsString() @MaxLength(200)
    institution?: string;

    @IsOptional() @IsIn(CONTACT_TYPES)
    type?: ContactType;

    @IsOptional() @Matches(COUNTRY_PATTERN)
    country?: string;
}

export class PartnerContactInput extends PartnerContactFieldsDto {
    // Validity is checked per row in the service, so one bad row does not 400 the batch.
    @IsString() @MaxLength(254)
    email!: string;
}

export class AddPartnerContactsDto {
    @IsArray() @ArrayMinSize(1) @ArrayMaxSize(MAX_ADD_ROWS) @ValidateNested({ each: true }) @Type(() => PartnerContactInput)
    contacts!: PartnerContactInput[];
}

export class ListPartnerContactsQuery {
    @IsOptional() @IsString() @MaxLength(200)
    search?: string;

    @IsOptional() @IsIn(CONTACT_TYPES)
    type?: ContactType;

    @IsOptional() @Matches(COUNTRY_PATTERN)
    country?: string;

    @IsOptional() @IsIn(CONTACT_STATUSES)
    status?: ContactStatus;

    @IsOptional() @Type(() => Number) @IsInt() @Min(1)
    page: number = 1;

    @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
    pageSize: number = 50;
}

export interface PartnerContactDto {
    id: number;
    email: string;
    name: string;
    institution: string | null;
    type: ContactType | null;
    country: string | null;
    status: ContactStatus;
    addedBy: { id: string; name: string } | null;
    addedAt: string | null;
}

export interface AddRowResult {
    email: string;
    outcome: RowOutcome;
    reason?: SkipReason;
}

export interface AddPartnerContactsResponse {
    results: AddRowResult[];
    counts: Record<RowOutcome, number>;
}

export interface ListPartnerContactsResponse {
    contacts: PartnerContactDto[];
    total: number;
    page: number;
    pageSize: number;
}
