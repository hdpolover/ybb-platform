import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsOptional, IsString, IsUUID, MaxLength, ValidateNested } from 'class-validator';

// Bodies are rich-text HTML. The longest real one in production is about 12,300 characters
// (2026-12-03), so this refuses nobody and still bounds what the list and email paths process.
export const SUPPORT_MESSAGE_MAX_LENGTH = 20_000;
const MESSAGE_TOO_LONG = 'Your message is too long. Please shorten it, or attach a file instead.';
// Column sizes: subject VARCHAR(255), category and sub_category VARCHAR(100).
const SUBJECT_MAX_LENGTH = 255;
const CATEGORY_MAX_LENGTH = 100;
// The portal allows 6 files per message; real URLs are about 160 characters and file ids are UUIDs.
const ATTACHMENTS_MAX_COUNT = 10;
const FILE_URL_MAX_LENGTH = 2048;
const FILE_NAME_MAX_LENGTH = 255;

export class SupportTicketAttachmentDto {
    @ApiProperty()
    @IsString()
    @MaxLength(FILE_NAME_MAX_LENGTH)
    fileId: string;

    @ApiProperty()
    @IsString()
    @MaxLength(FILE_NAME_MAX_LENGTH)
    fileName: string;

    @ApiProperty()
    @IsString()
    @MaxLength(FILE_URL_MAX_LENGTH)
    fileUrl: string;

    @ApiProperty({ required: false })
    @IsOptional()
    @IsString()
    mimeType?: string;

    @ApiProperty({ required: false })
    @IsOptional()
    @IsString()
    uploadedAt?: string;
}

export class CreateSupportTicketDto {
    @ApiProperty({ required: false })
    @IsOptional()
    @IsUUID()
    programId?: string;

    @ApiProperty()
    @IsString()
    @MaxLength(CATEGORY_MAX_LENGTH)
    category: string;

    @ApiProperty({ required: false })
    @IsOptional()
    @IsString()
    @MaxLength(CATEGORY_MAX_LENGTH)
    subCategory?: string;

    @ApiProperty()
    @IsString()
    @MaxLength(SUBJECT_MAX_LENGTH, { message: 'The subject is too long (255 characters at most).' })
    subject: string;

    @ApiProperty()
    @IsString()
    @MaxLength(SUPPORT_MESSAGE_MAX_LENGTH, { message: MESSAGE_TOO_LONG })
    description: string;

    @ApiProperty({ type: [SupportTicketAttachmentDto], required: false })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(ATTACHMENTS_MAX_COUNT)
    @ValidateNested({ each: true })
    @Type(() => SupportTicketAttachmentDto)
    attachments?: SupportTicketAttachmentDto[];

}

export class ReplySupportTicketDto {
    @ApiProperty()
    @IsString()
    @MaxLength(SUPPORT_MESSAGE_MAX_LENGTH, { message: MESSAGE_TOO_LONG })
    message: string;

    @ApiProperty({ type: [SupportTicketAttachmentDto], required: false })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(ATTACHMENTS_MAX_COUNT)
    @ValidateNested({ each: true })
    @Type(() => SupportTicketAttachmentDto)
    attachments?: SupportTicketAttachmentDto[];
}

export class SupportTicketMessageResponseDto {
    @ApiProperty()
    id: string;

    @ApiProperty()
    message: string;

    @ApiProperty()
    isFromAdmin: boolean;

    @ApiProperty()
    senderName: string;

    @ApiProperty()
    createdAt: Date;

    @ApiProperty({ type: [SupportTicketAttachmentDto] })
    attachments: SupportTicketAttachmentDto[];
}

export class SupportTicketResponseDto {
    @ApiProperty()
    id: string;

    @ApiProperty()
    ticketNumber: string;

    @ApiProperty()
    category: string;

    @ApiProperty({ required: false })
    subCategory?: string | null;

    @ApiProperty()
    subject: string;

    @ApiProperty({ required: false })
    description?: string;

    @ApiProperty()
    status: string;

    @ApiProperty()
    priority: string;

    @ApiProperty()
    createdAt: Date;

    @ApiProperty()
    updatedAt: Date;

    @ApiProperty({ type: [SupportTicketMessageResponseDto], required: false })
    messages?: SupportTicketMessageResponseDto[];
}
